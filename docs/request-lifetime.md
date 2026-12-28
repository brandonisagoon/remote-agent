# Request deadlines

Authenticated activity and inspection reads have a 60-second deadline. After it, the server returns HTTP 504 with `REQUEST_DEADLINE`, the names of the stages that ran and how to retry. `Server-Timing` reports how long each finished stage took. Neither includes provider responses, history, paths or credentials.

Bun closes a silent HTTP request after about 12 seconds. `server.timeout(request, 0)` prevents that over TCP, but does nothing on a Unix socket, so the control socket sets `idleTimeout: 255`, the most Bun allows. Only the handlers above extend the default for TCP requests, and they restore it to leave 15 seconds for writing the response.

References: [Bun server timeouts](https://bun.com/docs/runtime/http/server#idletimeout), [the Unix socket report](https://github.com/oven-sh/bun/issues/43816).
