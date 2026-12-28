#include "../StarlingMonkey/builtins/web/performance.h"
#include "./builtins/backend.h"
#include "./builtins/fastly.h"
#include "./builtins/fetch-event.h"
#include "./builtins/fetch/pending-request.h"
#include "./host-api/fastly.h"
#include "./host-api/host_api_fastly.h"
#include "extension-api.h"
#include "host_api.h"
#include <chrono>
#include <wasi/libc-environ.h>

#ifdef ENABLE_JS_NIGHTMONKEY
#include "runtime/NightRegistration.h"
#endif

using fastly::fetch_event::FetchEvent;
using std::chrono::duration_cast;
using std::chrono::microseconds;
using std::chrono::system_clock;

// This is the set of builtins that have RequestState types
// that need resetting upon every request. Simply add new builtins
// to this list, and they will be picked up by the reset machinery.
// Note that this variable is only used for its type; it is a way of
// carrying around a variadic template parameter pack.
static constexpr fastly::state::BuiltinsList<fastly::fastly::Fastly, fastly::backend::Backend,
                                             fastly::fetch::PendingRequest>
    builtins_with_request_state;

namespace fastly::runtime {
api::Engine *ENGINE;

// Install corresponds to Wizer time, so we configure the engine here
bool install(api::Engine *engine) {
#if defined(JS_GC_ZEAL) && defined(FASTLY_GC_FREQUENCY)
  JS::SetGCZeal(engine->cx(), 2, FASTLY_GC_FREQUENCY);
#endif
  ENGINE = engine;

  return true;
}

// Request failures retire the sandbox cleanly; only runtime failures require a nonzero exit.
enum class RequestOutcome { reuse, retire, fatal };

RequestOutcome retire_request(JS::HandleObject fetch_event,
                              const char *context = "handling request") {
  if (JS_IsExceptionPending(ENGINE->cx())) {
    bool out_of_memory = JS_IsThrowingOutOfMemory(ENGINE->cx());
    ENGINE->dump_pending_exception(context);
    if (out_of_memory) {
      return RequestOutcome::fatal;
    }
  }
  if (!FetchEvent::response_started(fetch_event) &&
      !FetchEvent::respondWithError(ENGINE->cx(), fetch_event)) {
    bool out_of_memory = JS_IsThrowingOutOfMemory(ENGINE->cx());
    ENGINE->dump_pending_exception("sending error response");
    if (out_of_memory) {
      return RequestOutcome::fatal;
    }
  }
  return RequestOutcome::retire;
}

RequestOutcome handle_incoming(host_api::Request req) {
  builtins::web::performance::Performance::timeOrigin.emplace(
      std::chrono::high_resolution_clock::now());

  double total_compute = 0;
  std::chrono::system_clock::time_point start;
  if (ENGINE->debug_logging_enabled()) {
    start = system_clock::now();
  }

  __wasilibc_ensure_environ();

  if (ENGINE->debug_logging_enabled()) {
    const char *ver = getenv("FASTLY_SERVICE_VERSION");
    printf("Running JS handleRequest function for Fastly Compute service version %s\n",
           ver ? ver : "unknown");
    fflush(stdout);
  }

  RootedObject fetch_event(ENGINE->cx(), FetchEvent::create(ENGINE->cx()));
  if (!fetch_event) {
    ENGINE->dump_pending_exception("creating FetchEvent");
    return RequestOutcome::fatal;
  }
  if (!FetchEvent::init_request(ENGINE->cx(), fetch_event, req.req, req.body)) {
    // init_request only touches request-side state, so it's still safe to send a 500 here.
    return retire_request(fetch_event, "initialization of FetchEvent");
  }

  if (ENGINE->debug_logging_enabled()) {
    fetch_event::dispatch_fetch_event(fetch_event, &total_compute);
  } else {
    fetch_event::dispatch_fetch_event(fetch_event);
  }

  // Loop until no more resolved promises or backend requests are pending.
  if (ENGINE->debug_logging_enabled()) {
    printf("Start processing async jobs ...\n");
    fflush(stdout);
  }

  bool success = ENGINE->run_event_loop();

  if (JS_IsExceptionPending(ENGINE->cx())) {
    return retire_request(fetch_event, "evaluating code");
  }
  if (!success) {
    if (ENGINE->has_pending_async_tasks()) {
      fprintf(stderr, "Warning: JS event loop terminated with async tasks pending. "
                      "Use FetchEvent#waitUntil to extend the service's lifetime "
                      "if needed.\n");
    } else {
      fprintf(stderr, "Warning: JS event loop terminated without completing the request.\n");
    }
    return retire_request(fetch_event);
  }

  if (ENGINE->has_pending_async_tasks()) {
    if (ENGINE->debug_logging_enabled()) {
      fprintf(stderr, "Warning: JS event loop terminated with async tasks pending. "
                      "Use FetchEvent#waitUntil to extend the service's lifetime "
                      "if needed.\n");
    }
    return retire_request(fetch_event);
  }

  // Respond with status `500` if no response was ever sent.
  if (!FetchEvent::response_started(fetch_event)) {
    fprintf(stderr, "Warning: request completed without a response.\n");
    return retire_request(fetch_event);
  }

  if (ENGINE->debug_logging_enabled()) {
    auto end = system_clock::now();
    double diff = duration_cast<microseconds>(end - start).count();
    printf("Done. Total request processing time: %fms. Total compute time: %fms\n", diff / 1000,
           total_compute / 1000);
  }

  if (!state::Manager::reset_all_request_states(builtins_with_request_state, ENGINE->cx())) {
    fprintf(stderr, "Error: failed to reset request state.\n");
    ENGINE->dump_pending_exception("resetting request state");
    return RequestOutcome::fatal;
  }
  ENGINE->clear_unhandled_promise_rejections();

  return RequestOutcome::reuse;
}

} // namespace fastly::runtime

int main(int argc, const char *argv[]) {
  using fastly::fastly::Fastly;
  using fastly::runtime::ENGINE;

#ifdef ENABLE_JS_NIGHTMONKEY
  // NightActivate must run post-wizer: during wizer, gNightRegistration.compiled
  // is false (nightmonkey's AOT pass runs after wizer), so the activate call in
  // exports_wasi_cli_run_run no-ops. Without activation, compiled bodies run
  // against an empty atom table and crash in AtomIdChecked.
  if (js::night::gNightRegistration.compiled && !JS::NightActivate(ENGINE->cx())) {
    fprintf(stderr, "NightActivate failed\n");
    return -1;
  }
#endif

  if (!fastly::state::Manager::snapshot_all_request_states(builtins_with_request_state,
                                                           ENGINE->cx())) {
    return -1;
  }

  host_api::HttpReqPromise::DownstreamNextOptions options;
  if (Fastly::request_state->reusable_sandbox_options.between_request_timeout()) {
    options.timeout_ms = static_cast<uint32_t>(
        Fastly::request_state->reusable_sandbox_options.between_request_timeout().value().count());
  }

  auto req = host_api::Request::downstream_get();
  if (req.is_err()) {
    HANDLE_ERROR(ENGINE->cx(), *req.to_err());
    return 1;
  }

  const auto max_requests =
      Fastly::request_state->reusable_sandbox_options.max_requests().value_or(1);
  std::size_t requests_handled = 0;
  const auto start_time = std::chrono::high_resolution_clock::now();
  while (true) {
    auto outcome = fastly::runtime::handle_incoming(req.unwrap());
    if (outcome == fastly::runtime::RequestOutcome::retire) {
      return 0;
    }

    if (outcome == fastly::runtime::RequestOutcome::fatal) {
      if (ENGINE->debug_logging_enabled()) {
        printf("Fatal runtime failure, exiting process.\n");
        fflush(stdout);
      }
      return 1;
    }

    requests_handled++;

    // Check if we should exit based on configured max requests
    // Note that a max request value of 0 means unlimited,
    // so we only check the max requests condition if max_requests is greater than 0.
    if (max_requests > 0 && requests_handled >= max_requests) {
      if (fastly::runtime::ENGINE->debug_logging_enabled()) {
        printf("Max requests handled (%zu), exiting process.\n", requests_handled);
      }
      break;
    }

    // Check if we should exit based on configured sandbox timeout
    if (Fastly::request_state->reusable_sandbox_options.sandbox_timeout()) {
      auto now = std::chrono::high_resolution_clock::now();
      auto elapsed = now - start_time;
      if (elapsed >= Fastly::request_state->reusable_sandbox_options.sandbox_timeout().value()) {
        if (fastly::runtime::ENGINE->debug_logging_enabled()) {
          printf("Sandbox timeout reached (%llu ms), exiting process.\n",
                 std::chrono::duration_cast<std::chrono::milliseconds>(elapsed).count());
        }
        break;
      }
    }

    // Check if we should exit based on configured max memory usage
    if (Fastly::request_state->reusable_sandbox_options.max_memory_mib()) {
      uint32_t heap_mib;
      if (fastly::compute_get_heap_mib(&heap_mib) != 0) {
        // If we fail to get heap memory usage, log a warning but continue anyway since this isn't a
        // critical failure.
        if (fastly::runtime::ENGINE->debug_logging_enabled()) {
          printf("Failed to get heap memory usage, continuing anyway.\n");
        }
      } else if (heap_mib >=
                 Fastly::request_state->reusable_sandbox_options.max_memory_mib().value()) {
        if (fastly::runtime::ENGINE->debug_logging_enabled()) {
          printf("Max memory exceeded (heap usage: %u MiB, max: %u MiB), exiting process.\n",
                 heap_mib,
                 Fastly::request_state->reusable_sandbox_options.max_memory_mib().value());
        }
        break;
      }
    }

    auto next = host_api::HttpReqPromise::downstream_next(options);
    if (next.is_err()) {
      if (fastly::runtime::ENGINE->debug_logging_enabled()) {
        printf("HOSTCALL: downstream_next() failed with code %hhu\n", *next.to_err());
      }
      HANDLE_ERROR(ENGINE->cx(), *next.to_err());
      return 1;
    }

    req = next.unwrap().wait();
    if (req.is_err()) {
      if (*req.to_err() == FASTLY_HOST_ERROR_OPTIONAL_NONE) {
        break;
      }
      HANDLE_ERROR(ENGINE->cx(), *req.to_err());
      return 1;
    }

    if (JS_IsExceptionPending(ENGINE->cx())) {
      ENGINE->dump_pending_exception("running event loop");
      return 1;
    }
    ENGINE->reset();
  }

  if (fastly::runtime::ENGINE->debug_logging_enabled()) {
    printf("Exiting process after handling %zu requests.\n", requests_handled);
    fflush(stdout);
  }

  return 0;
}
