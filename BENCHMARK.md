# microdose v2 — Overhead & Footprint Benchmark Suite

Parity-verified benchmarks measuring how little CPU and memory overhead **`microdose` v2.0.0** adds over raw `node:http` and `Bun.serve` compared to modern Node.js and Bun frameworks — with **identical HTTP work** (weak SHA-1 ETag hashing, `If-None-Match` → `304`, RFC 9110 `Accept` content negotiation + `Vary: Accept`, `Content-Type; charset=utf-8`, `Content-Length`, `X-Powered-By`, and JSON body parsing) across a **20-route** service.

## Test Environment & Methodology

- **Hardware**: Apple M1 Max (10 cores, 32 GB RAM), macOS 26.6.2
- **Runtimes**: Node `v26.13.0` · Bun `1.3.14`
- **Load Generator**: `oha 1.17.0` (Rust multi-threaded HTTP/1.1 keep-alive client; prevents JS load-generator CPU bottlenecks)
- **Protocol**: Automated HTTP parity pre-flight gate (`benchmark/parity-check.mjs`) → 2s warm-up (`-c 64`) → 3 timed trials × 5s (`-c 128 -w`) with 500ms cooldown; median reported; **0 transport/status errors** enforced.
- **App Topology**: Every server registers **20 identical routes** (14 filler REST endpoints + 5 benchmarked endpoints + `/health`) so linear routers cannot game a 1-route table.
- **Zero Shortcuts**: No `TURBO_MODE` routing bypass, no static pre-cached ETags, no skipped SHA-1 hashing on `POST`. Every Parity Mode request computes a fresh weak SHA-1 ETag and sets full headers.

### Pinned Package Versions

| Package | Version | Parity ETag Implementation |
|---|---|---|
| `microdose` | `2.0.0` | Built-in `etag()` (`Bun.SHA1.hash` / `node:crypto.hash("sha1")`, Express byte-identical) |
| `express` | `5.3.0` | Built-in weak SHA-1 ETag (default ON) |
| `fastify` | `5.12.8` | Official `@fastify/etag@6.2.2` (`{ algorithm: 'sha1', weak: true }`) |
| `hono` | `5.0.0` | Official `hono/etag` (`{ weak: true }`) + `@hono/node-server@2.1.11` (+ SHA-1 ETag on POST) |
| `elysia` | `1.4.32` | `mapResponse` weak SHA-1 ETag (`Bun.SHA1.hash`) + `fresh@3.0.0` |
| `koa` | `3.3.0` | `@koa/router@15.7.1` + weak SHA-1 ETag (`crypto.hash`) + `ctx.fresh` |

### Parity Gate Verification

Before every benchmark run, `benchmark/parity-check.mjs` asserts across **every** framework:
- Exact HTTP status codes (`200`, `201`, `304`, `404`, `406`), exact JSON/HTML/text bodies, exact UTF-8 `Content-Length`, lowercase `Content-Type` with `charset=utf-8`, `Vary: Accept` on negotiated routes, `X-Powered-By`, and `HEAD /` empty body with matching `ETag`/`Content-Length`.
- Weak SHA-1 ETag present in Parity Mode (`^W\/"[^"]+"$`), absent in Lean Mode, and **byte-for-byte identical** between `microdose v2` and `Express 5`.

## Node.js Results (`node v26.13.0`)

### Overview Matrix (Median Req/sec)

| Framework | static_html | dynamic_json | conditional_304 | negotiate_accept | post_json | lean_json | Peak RSS |
|---|---:|---:|---:|---:|---:|---:|---:|
| raw node:http | 68,160 | 61,340 | 62,271 | 53,953 | 56,221 | 70,680 | 132.0 MB |
| **microdose v2** | 66,385 | 61,256 | 61,379 | 58,512 | 53,264 | 69,299 | 133.5 MB |
| Fastify 5 | 62,979 | 59,367 | 59,722 | 51,525 | 50,180 | 67,354 | 143.3 MB |
| Hono 5 | 26,385 | 25,355 | 23,939 | 23,624 | 41,885 | 60,767 | 158.9 MB |
| Koa 3 | 50,173 | 42,421 | 39,232 | 35,982 | 37,563 | 47,090 | 149.1 MB |
| Express 5 | 46,140 | 41,540 | 41,090 | 36,776 | 36,810 | 46,288 | 152.0 MB |

### Node — Static HTML (GET /)

| Framework | Req/sec (median) | vs Express 5 | p50 (ms) | p95 (ms) | p99 (ms) | Peak RSS (MB) | Errors |
|---|---:|---:|---:|---:|---:|---:|---:|
| raw node:http | 68,160 | 1.48x | 1.85 | 1.99 | 2.31 | 132.0 | 0 |
| **microdose v2** | 66,385 | 1.44x | 1.90 | 2.05 | 2.20 | 133.5 | 0 |
| Fastify 5 | 62,979 | 1.36x | 1.99 | 2.23 | 2.41 | 143.3 | 0 |
| Koa 3 | 50,173 | 1.09x | 2.51 | 2.74 | 2.98 | 149.1 | 0 |
| Express 5 | 46,140 | 1.00x | 2.72 | 3.05 | 3.27 | 152.0 | 0 |
| Hono 5 | 26,385 | 0.57x | 4.69 | 7.45 | 8.60 | 158.9 | 0 |

### Node — Dynamic JSON (GET /api/users/42?fields=...)

| Framework | Req/sec (median) | vs Express 5 | p50 (ms) | p95 (ms) | p99 (ms) | Peak RSS (MB) | Errors |
|---|---:|---:|---:|---:|---:|---:|---:|
| raw node:http | 61,340 | 1.48x | 2.05 | 2.20 | 2.39 | 132.0 | 0 |
| **microdose v2** | 61,256 | 1.47x | 2.06 | 2.22 | 2.43 | 133.5 | 0 |
| Fastify 5 | 59,367 | 1.43x | 2.11 | 2.44 | 2.68 | 143.3 | 0 |
| Koa 3 | 42,421 | 1.02x | 2.95 | 3.34 | 3.55 | 149.1 | 0 |
| Express 5 | 41,540 | 1.00x | 3.00 | 3.43 | 3.69 | 152.0 | 0 |
| Hono 5 | 25,355 | 0.61x | 4.90 | 7.79 | 8.81 | 158.9 | 0 |

### Node — Conditional 304 (If-None-Match)

| Framework | Req/sec (median) | vs Express 5 | p50 (ms) | p95 (ms) | p99 (ms) | Peak RSS (MB) | Errors |
|---|---:|---:|---:|---:|---:|---:|---:|
| raw node:http | 62,271 | 1.52x | 2.02 | 2.17 | 2.41 | 132.0 | 0 |
| **microdose v2** | 61,379 | 1.49x | 2.06 | 2.20 | 2.34 | 133.5 | 0 |
| Fastify 5 | 59,722 | 1.45x | 2.10 | 2.43 | 2.66 | 143.3 | 0 |
| Express 5 | 41,090 | 1.00x | 3.05 | 3.48 | 3.74 | 152.0 | 0 |
| Koa 3 | 39,232 | 0.95x | 3.15 | 3.74 | 4.65 | 149.1 | 0 |
| Hono 5 | 23,939 | 0.58x | 5.15 | 8.38 | 9.44 | 158.9 | 0 |

### Node — Accept Negotiation (GET /api/items/42)

| Framework | Req/sec (median) | vs Express 5 | p50 (ms) | p95 (ms) | p99 (ms) | Peak RSS (MB) | Errors |
|---|---:|---:|---:|---:|---:|---:|---:|
| **microdose v2** | 58,512 | 1.59x | 2.16 | 2.32 | 2.46 | 133.5 | 0 |
| raw node:http | 53,953 | 1.47x | 2.34 | 2.53 | 2.67 | 132.0 | 0 |
| Fastify 5 | 51,525 | 1.40x | 2.43 | 2.75 | 2.99 | 143.3 | 0 |
| Express 5 | 36,776 | 1.00x | 3.38 | 3.94 | 4.29 | 152.0 | 0 |
| Koa 3 | 35,982 | 0.98x | 3.53 | 3.85 | 4.79 | 149.1 | 0 |
| Hono 5 | 23,624 | 0.64x | 5.33 | 8.34 | 9.64 | 158.9 | 0 |

### Node — JSON Body Parse (POST /api/users)

| Framework | Req/sec (median) | vs Express 5 | p50 (ms) | p95 (ms) | p99 (ms) | Peak RSS (MB) | Errors |
|---|---:|---:|---:|---:|---:|---:|---:|
| raw node:http | 56,221 | 1.53x | 2.24 | 2.42 | 2.64 | 132.0 | 0 |
| **microdose v2** | 53,264 | 1.45x | 2.35 | 2.56 | 3.65 | 133.5 | 0 |
| Fastify 5 | 50,180 | 1.36x | 2.48 | 2.82 | 3.32 | 143.3 | 0 |
| Hono 5 | 41,885 | 1.14x | 2.98 | 3.36 | 3.58 | 158.9 | 0 |
| Koa 3 | 37,563 | 1.02x | 3.38 | 3.70 | 6.16 | 149.1 | 0 |
| Express 5 | 36,810 | 1.00x | 3.36 | 3.95 | 4.29 | 152.0 | 0 |

### Node — Lean JSON (etag & x-powered-by OFF)

| Framework | Req/sec (median) | vs Express 5 | p50 (ms) | p95 (ms) | p99 (ms) | Peak RSS (MB) | Errors |
|---|---:|---:|---:|---:|---:|---:|---:|
| raw node:http | 70,680 | 1.53x | 1.79 | 1.93 | 2.17 | 85.3 | 0 |
| **microdose v2** | 69,299 | 1.50x | 1.82 | 1.96 | 2.45 | 88.5 | 0 |
| Fastify 5 | 67,354 | 1.46x | 1.87 | 2.00 | 2.15 | 93.4 | 0 |
| Hono 5 | 60,767 | 1.31x | 2.08 | 2.25 | 2.38 | 91.7 | 0 |
| Koa 3 | 47,090 | 1.02x | 2.66 | 2.96 | 4.02 | 118.7 | 0 |
| Express 5 | 46,288 | 1.00x | 2.71 | 3.05 | 3.60 | 106.7 | 0 |

## Bun Results (`bun 1.3.14`)

### Overview Matrix (Median Req/sec)

| Framework | static_html | dynamic_json | conditional_304 | negotiate_accept | post_json | lean_json | Peak RSS |
|---|---:|---:|---:|---:|---:|---:|---:|
| raw Bun.serve | 71,504 | 61,667 | 63,127 | 57,509 | 57,274 | 71,185 | 71.6 MB |
| **microdose v2** | 66,255 | 61,427 | 62,223 | 57,874 | 55,656 | 71,183 | 84.2 MB |
| Elysia 1.4 | 57,475 | 49,160 | 51,997 | 43,603 | 41,053 | 68,799 | 140.6 MB |
| Hono 5 | 24,774 | 24,205 | 19,747 | 22,290 | 45,169 | 66,671 | 372.9 MB |
| Fastify 5 | 51,523 | 49,009 | 49,939 | 44,106 | 38,373 | 56,260 | 155.3 MB |
| Express 5 | 46,897 | 42,676 | 42,116 | 38,057 | 30,813 | 46,832 | 199.3 MB |

### Bun — Static HTML (GET /)

| Framework | Req/sec (median) | vs Express 5 | p50 (ms) | p95 (ms) | p99 (ms) | Peak RSS (MB) | Errors |
|---|---:|---:|---:|---:|---:|---:|---:|
| raw Bun.serve | 71,504 | 1.52x | 1.75 | 1.97 | 3.22 | 71.6 | 0 |
| **microdose v2** | 66,255 | 1.41x | 1.89 | 2.15 | 3.14 | 84.2 | 0 |
| Elysia 1.4 | 57,475 | 1.23x | 2.15 | 2.67 | 3.40 | 140.6 | 0 |
| Fastify 5 | 51,523 | 1.10x | 2.40 | 2.97 | 3.28 | 155.3 | 0 |
| Express 5 | 46,897 | 1.00x | 2.63 | 3.33 | 3.61 | 199.3 | 0 |
| Hono 5 | 24,774 | 0.53x | 5.11 | 6.99 | 10.09 | 372.9 | 0 |

### Bun — Dynamic JSON (GET /api/users/42?fields=...)

| Framework | Req/sec (median) | vs Express 5 | p50 (ms) | p95 (ms) | p99 (ms) | Peak RSS (MB) | Errors |
|---|---:|---:|---:|---:|---:|---:|---:|
| raw Bun.serve | 61,667 | 1.44x | 2.03 | 2.29 | 2.58 | 71.6 | 0 |
| **microdose v2** | 61,427 | 1.44x | 2.03 | 2.31 | 2.72 | 84.2 | 0 |
| Elysia 1.4 | 49,160 | 1.15x | 2.49 | 3.10 | 4.84 | 140.6 | 0 |
| Fastify 5 | 49,009 | 1.15x | 2.53 | 3.13 | 3.39 | 155.3 | 0 |
| Express 5 | 42,676 | 1.00x | 2.88 | 3.66 | 4.10 | 199.3 | 0 |
| Hono 5 | 24,205 | 0.57x | 5.43 | 7.31 | 9.80 | 372.9 | 0 |

### Bun — Conditional 304 (If-None-Match)

| Framework | Req/sec (median) | vs Express 5 | p50 (ms) | p95 (ms) | p99 (ms) | Peak RSS (MB) | Errors |
|---|---:|---:|---:|---:|---:|---:|---:|
| raw Bun.serve | 63,127 | 1.50x | 1.99 | 2.24 | 2.50 | 71.6 | 0 |
| **microdose v2** | 62,223 | 1.48x | 2.01 | 2.28 | 2.69 | 84.2 | 0 |
| Elysia 1.4 | 51,997 | 1.23x | 2.39 | 2.79 | 4.63 | 140.6 | 0 |
| Fastify 5 | 49,939 | 1.19x | 2.47 | 3.08 | 3.44 | 155.3 | 0 |
| Express 5 | 42,116 | 1.00x | 2.92 | 3.74 | 4.26 | 199.3 | 0 |
| Hono 5 | 19,747 | 0.47x | 6.29 | 7.77 | 12.57 | 372.9 | 0 |

### Bun — Accept Negotiation (GET /api/items/42)

| Framework | Req/sec (median) | vs Express 5 | p50 (ms) | p95 (ms) | p99 (ms) | Peak RSS (MB) | Errors |
|---|---:|---:|---:|---:|---:|---:|---:|
| **microdose v2** | 57,874 | 1.52x | 2.15 | 2.48 | 3.09 | 84.2 | 0 |
| raw Bun.serve | 57,509 | 1.51x | 2.17 | 2.46 | 2.83 | 71.6 | 0 |
| Fastify 5 | 44,106 | 1.16x | 2.79 | 3.46 | 3.77 | 155.3 | 0 |
| Elysia 1.4 | 43,603 | 1.15x | 2.87 | 3.41 | 5.39 | 140.6 | 0 |
| Express 5 | 38,057 | 1.00x | 3.22 | 4.10 | 4.51 | 199.3 | 0 |
| Hono 5 | 22,290 | 0.59x | 6.40 | 8.10 | 9.39 | 372.9 | 0 |

### Bun — JSON Body Parse (POST /api/users)

| Framework | Req/sec (median) | vs Express 5 | p50 (ms) | p95 (ms) | p99 (ms) | Peak RSS (MB) | Errors |
|---|---:|---:|---:|---:|---:|---:|---:|
| raw Bun.serve | 57,274 | 1.86x | 2.19 | 2.43 | 2.74 | 71.6 | 0 |
| **microdose v2** | 55,656 | 1.81x | 2.25 | 2.56 | 3.02 | 84.2 | 0 |
| Hono 5 | 45,169 | 1.47x | 2.78 | 3.20 | 5.16 | 372.9 | 0 |
| Elysia 1.4 | 41,053 | 1.33x | 3.04 | 3.60 | 5.79 | 140.6 | 0 |
| Fastify 5 | 38,373 | 1.25x | 3.21 | 4.01 | 4.33 | 155.3 | 0 |
| Express 5 | 30,813 | 1.00x | 3.99 | 5.08 | 5.46 | 199.3 | 0 |

### Bun — Lean JSON (etag & x-powered-by OFF)

| Framework | Req/sec (median) | vs Express 5 | p50 (ms) | p95 (ms) | p99 (ms) | Peak RSS (MB) | Errors |
|---|---:|---:|---:|---:|---:|---:|---:|
| raw Bun.serve | 71,185 | 1.52x | 1.77 | 1.95 | 3.30 | 49.9 | 0 |
| **microdose v2** | 71,183 | 1.52x | 1.76 | 1.96 | 2.48 | 70.6 | 0 |
| Elysia 1.4 | 68,799 | 1.47x | 1.82 | 2.05 | 2.72 | 80.7 | 0 |
| Hono 5 | 66,671 | 1.42x | 1.88 | 2.16 | 2.75 | 70.0 | 0 |
| Fastify 5 | 56,260 | 1.20x | 2.21 | 2.69 | 2.89 | 190.6 | 0 |
| Express 5 | 46,832 | 1.00x | 2.63 | 3.30 | 3.60 | 196.6 | 0 |

## 2018 vs 2026 Retrospective

- **2018 v0.8 Benchmark (MacBook Pro 2015, Node 10, `autocannon -p 10 -c 1000`)**: `microdose` reported ~19,069 req/s (~22,398 with `TURBO_MODE`) vs Express 4 at ~11,899 req/s on a single `/` route, **without** ETag hashing, content negotiation, `Content-Length` byte accuracy, or full HTTP headers — making the 2018 comparison apples-to-oranges.
- **2026 v2.0 Benchmark (Apple M1 Max, Node 26 & Bun 1.3.14, `oha`)**: Every framework performs identical RFC 9110 work (weak SHA-1 ETag, `304`, `Accept` negotiation, `Vary`, `Content-Length`, JSON parsing) inside a realistic 20-route router, with Lean Mode reported separately to isolate pure framework routing + serialization overhead.

## Reproducing Locally

```bash
npm run build
npm run bench:parity   # Verify strict HTTP parity across all frameworks
npm run bench:all      # Run full Node + Bun suites and regenerate BENCHMARK.md
```
