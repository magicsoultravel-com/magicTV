package com.magictv.app

import android.content.res.AssetManager
import java.io.FileNotFoundException
import java.io.InputStream
import java.net.InetAddress
import java.net.ServerSocket
import java.net.Socket
import java.net.SocketTimeoutException
import java.net.URLDecoder
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.Executors
import java.util.concurrent.LinkedBlockingQueue

/**
 * Local HTTP server (port 8765) with two jobs:
 *
 *  1. Serve the bundled web app at http://127.0.0.1:8765/ for the WebView.
 *     ES modules require an http(s) origin — file:// assets hit CORS.
 *  2. The phone↔TV link API on the same port:
 *       POST /pair    {pin}                       -> {token} (no auth)
 *       POST /action  {…} + X-MagicTv-Token       -> {ok, snapshot}
 *       GET  /state?since=<seq> + token           -> {snapshot} (long-poll)
 *
 * Hand-rolled on ServerSocket (no third-party server dependency). One
 * thread per connection from a small pool; actions are serialized onto the
 * WebView thread by MainActivity via [actionHandler], which reports back
 * through per-request lanes ([completeAction]) keyed by request id.
 * Bodies carrying `"async":true` (slow ops: play/rotate/swap) are accepted
 * with 202 immediately; the authoritative snapshot follows via long-poll.
 */
class LinkServer(
    private val assets: AssetManager,
    private val pairing: PairingStore,
    private val actionHandler: (rawBody: String, requestId: String) -> Unit,
    private val snapshotProvider: () -> String,
    private val seqProvider: () -> Int,
    private val onStateChanged: (listener: () -> Unit) -> Unit
) {
    @Volatile private var running = false
    private var serverSocket: ServerSocket? = null
    private val pool = Executors.newFixedThreadPool(4)
    private val waiters = CopyOnWriteArrayList<Waiter>()

    /**
     * Per-request result lanes (replaces the single shared pendingResult,
     * which raced when two presses overlapped). Keys are request ids
     * generated here and echoed back through the JS bridge.
     */
    private val lanes = java.util.concurrent.ConcurrentHashMap<String, java.util.concurrent.CompletableFuture<Pair<Boolean, String>>>()
    private val laneSeq = java.util.concurrent.atomic.AtomicLong(0)

    /** Complete the lane for [requestId] (called from the JS bridge). */
    fun completeAction(requestId: String, ok: Boolean, snapshotJson: String) {
        lanes.remove(requestId)?.complete(ok to snapshotJson)
    }

    private data class Waiter(val since: Int, val queue: LinkedBlockingQueue<Unit>)

    @Synchronized
    fun start(port: Int = PORT): Boolean {
        if (running) return true
        return try {
            serverSocket = ServerSocket(port, 16, InetAddress.getByName("0.0.0.0"))
            running = true
            onStateChanged { notifyWaiters() }
            Thread({ acceptLoop() }, "magictv-http").apply { isDaemon = true }.start()
            Log.d(TAG, "listening on 0.0.0.0:$port")
            true
        } catch (e: Exception) {
            Log.e(TAG, "start failed", e)
            false
        }
    }

    @Synchronized
    fun stop() {
        running = false
        runCatching { serverSocket?.close() }
        serverSocket = null
        pool.shutdownNow()
        waiters.clear()
    }

    private fun acceptLoop() {
        while (running) {
            val socket = try {
                serverSocket?.accept()
            } catch (e: Exception) {
                if (running) Log.e(TAG, "accept failed", e)
                break
            } ?: break
            pool.execute { handle(socket) }
        }
    }

    private fun notifyWaiters() {
        waiters.forEach { it.queue.offer(Unit) }
    }

    private data class Request(
        val method: String,
        val path: String,
        val query: Map<String, String>,
        val headers: Map<String, String>,
        val body: String
    )

    private fun handle(socket: Socket) {
        socket.use { s ->
            s.soTimeout = SOCKET_TIMEOUT_MS
            try {
                val request = readRequest(s.getInputStream()) ?: return
                route(s, request)
            } catch (e: SocketTimeoutException) {
                // Idle connection — just close.
            } catch (e: Exception) {
                Log.e(TAG, "request failed", e)
                runCatching { writeResponse(s, 500, "text/plain", "Internal error") }
            }
        }
    }

    private fun readRequest(input: InputStream): Request? {
        val buf = ByteArray(1024)
        val raw = StringBuilder()
        var headerEnd = -1
        while (headerEnd < 0) {
            val n = input.read(buf)
            if (n < 0) return null
            raw.append(String(buf, 0, n, Charsets.ISO_8859_1))
            headerEnd = raw.indexOf("\r\n\r\n")
            if (raw.length > 64 * 1024) return null
        }
        val bodyStart = headerEnd + 4
        val lines = raw.substring(0, headerEnd).split("\r\n")
        val first = lines.firstOrNull()?.split(" ") ?: return null
        if (first.size < 2) return null
        val headers = mutableMapOf<String, String>()
        var body = raw.substring(bodyStart)
        var contentLength = 0
        for (line in lines.drop(1)) {
            val idx = line.indexOf(':')
            if (idx > 0) {
                val name = line.substring(0, idx).trim().lowercase()
                val value = line.substring(idx + 1).trim()
                headers[name] = value
                if (name == "content-length") contentLength = value.toIntOrNull() ?: 0
            }
        }
        while (body.length < contentLength) {
            val n = input.read(buf)
            if (n < 0) break
            body += String(buf, 0, n, Charsets.UTF_8)
        }
        if (body.length > contentLength && contentLength >= 0) body = body.substring(0, contentLength)
        val target = first[1]
        val q = target.indexOf('?')
        val path = if (q >= 0) target.substring(0, q) else target
        val query = mutableMapOf<String, String>()
        if (q >= 0) {
            target.substring(q + 1).split('&').forEach { pair ->
                val eq = pair.indexOf('=')
                if (eq > 0) {
                    query[URLDecoder.decode(pair.substring(0, eq), "UTF-8")] =
                        URLDecoder.decode(pair.substring(eq + 1), "UTF-8")
                }
            }
        }
        return Request(first[0].uppercase(), path, query, headers, body)
    }

    private fun route(socket: Socket, req: Request) {
        when {
            req.method == "OPTIONS" -> writeResponse(socket, 204, "text/plain", "", cors = true)
            req.path == "/pair" && req.method == "POST" -> handlePair(socket, req)
            req.path == "/action" && req.method == "POST" -> handleAction(socket, req)
            req.path == "/state" && req.method == "GET" -> handleState(socket, req)
            req.method == "GET" || req.method == "HEAD" -> serveAsset(socket, req, headOnly = req.method == "HEAD")
            else -> writeResponse(socket, 405, "text/plain", "Method not allowed", cors = true)
        }
    }

    private fun authorized(req: Request): Boolean {
        val header = req.headers["x-magictv-token"]
            ?: req.query["token"]
            ?: return false
        return pairing.isTokenValid(header)
    }

    private fun handlePair(socket: Socket, req: Request) {
        val pin = extractJsonString(req.body, "pin")
        if (pin == null || !pairing.checkPin(pin)) {
            writeJson(socket, 401, """{"error":"bad pin"}""")
            return
        }
        writeJson(socket, 200, """{"token":"${pairing.token()}"}""")
    }

    private fun handleAction(socket: Socket, req: Request) {
        if (!authorized(req)) {
            writeJson(socket, 401, """{"error":"unauthorized"}""")
            return
        }
        val requestId = "r" + laneSeq.incrementAndGet()
        val lane = java.util.concurrent.CompletableFuture<Pair<Boolean, String>>()
        lanes[requestId] = lane
        try {
            actionHandler(req.body, requestId)
            val async = req.body.contains("\"async\":true")
            if (async) {
                // Slow path (play/rotate/swap/station scan): accept now;
                // the authoritative snapshot arrives via long-poll.
                writeJson(socket, 202, """{"ok":true,"accepted":true,"snapshot":${snapshotProvider()}}""")
                return
            }
            val result = try {
                lane.get(FAST_ACTION_TIMEOUT_MS, java.util.concurrent.TimeUnit.MILLISECONDS)
            } catch (_: java.util.concurrent.TimeoutException) {
                lanes.remove(requestId)
                // TV handler is still running; tell the phone it's busy
                // rather than holding the socket — state still updates
                // via long-poll when it lands.
                writeJson(socket, 409, """{"error":"tv busy"}""")
                return
            } catch (_: InterruptedException) {
                Thread.currentThread().interrupt()
                lanes.remove(requestId)
                writeJson(socket, 409, """{"error":"tv busy"}""")
                return
            }
            val (ok, snapshot) = result
            writeJson(socket, if (ok) 200 else 400, """{"ok":$ok,"snapshot":$snapshot}""")
        } finally {
            lanes.remove(requestId)
        }
    }

    private fun handleState(socket: Socket, req: Request) {
        if (!authorized(req)) {
            writeJson(socket, 401, """{"error":"unauthorized"}""")
            return
        }
        val since = req.query["since"]?.toIntOrNull() ?: -1
        if (since < 0 || seqProvider() != since) {
            writeJson(socket, 200, """{"snapshot":${snapshotProvider()}}""")
            return
        }
        // Long-poll: hold until the next state change or the timeout lapses.
        val waiter = Waiter(since, LinkedBlockingQueue())
        waiters.add(waiter)
        try {
            waiter.queue.poll(LONG_POLL_MS, java.util.concurrent.TimeUnit.MILLISECONDS)
        } catch (_: InterruptedException) {
            Thread.currentThread().interrupt()
        } finally {
            waiters.remove(waiter)
        }
        writeJson(socket, 200, """{"snapshot":${snapshotProvider()}}""")
    }


    private fun serveAsset(socket: Socket, req: Request, headOnly: Boolean) {
        var path = req.path.removePrefix("/")
        if (path.isBlank()) path = "index.html"
        // Path traversal guard: assets only, no absolute/dot segments.
        if (path.contains("..") || path.startsWith("/")) {
            writeResponse(socket, 404, "text/plain", "Not found", cors = true)
            return
        }
        try {
            val bytes = assets.open(path).use { it.readBytes() }
            val mime = mimeFor(path)
            writeBytes(socket, 200, mime, bytes, headOnly)
        } catch (_: FileNotFoundException) {
            writeResponse(socket, 404, "text/plain", "Not found: $path", cors = true)
        }
    }

    private fun mimeFor(path: String): String = when (path.substringAfterLast('.', "").lowercase()) {
        "html" -> "text/html; charset=utf-8"
        "js", "mjs" -> "text/javascript; charset=utf-8"
        "css" -> "text/css; charset=utf-8"
        "json" -> "application/json; charset=utf-8"
        "svg" -> "image/svg+xml"
        "png" -> "image/png"
        "jpg", "jpeg" -> "image/jpeg"
        "gif" -> "image/gif"
        "webp" -> "image/webp"
        "ico" -> "image/x-icon"
        "wasm" -> "application/wasm"
        else -> "application/octet-stream"
    }

    private fun extractJsonString(body: String, key: String): String? {
        val pattern = Regex("\"$key\"\\s*:\\s*\"([^\"]*)\"")
        return pattern.find(body)?.groupValues?.getOrNull(1)
    }

    private fun writeJson(socket: Socket, code: Int, json: String) =
        writeResponse(socket, code, "application/json; charset=utf-8", json, cors = true)

    private fun writeResponse(socket: Socket, code: Int, mime: String, text: String, cors: Boolean = false) =
        writeBytes(socket, code, mime, text.toByteArray(Charsets.UTF_8), headOnly = false, cors = cors)

    private fun writeBytes(socket: Socket, code: Int, mime: String, bytes: ByteArray, headOnly: Boolean, cors: Boolean = false) {
        val reason = when (code) {
            200 -> "OK"; 202 -> "Accepted"; 204 -> "No Content"; 400 -> "Bad Request"
            401 -> "Unauthorized"; 404 -> "Not Found"; 409 -> "Conflict"
            405 -> "Method Not Allowed"; 500 -> "Internal Server Error"
            504 -> "Gateway Timeout"; else -> "OK"
        }
        val sb = StringBuilder()
        sb.append("HTTP/1.1 $code $reason\r\n")
        sb.append("Content-Type: $mime\r\n")
        sb.append("Content-Length: ${bytes.size}\r\n")
        sb.append("Cache-Control: no-cache\r\n")
        if (cors) {
            sb.append("Access-Control-Allow-Origin: *\r\n")
            sb.append("Access-Control-Allow-Methods: GET, POST, OPTIONS\r\n")
            sb.append("Access-Control-Allow-Headers: Content-Type, X-MagicTv-Token\r\n")
            sb.append("Access-Control-Expose-Headers: X-MagicTv-Token\r\n")
        }
        sb.append("\r\n")
        val out = socket.getOutputStream()
        out.write(sb.toString().toByteArray(Charsets.ISO_8859_1))
        if (!headOnly) out.write(bytes)
        out.flush()
    }

    companion object {
        private const val TAG = "MagicTvLinkServer"
        const val PORT = 8765
        private const val SOCKET_TIMEOUT_MS = 40_000
        private const val FAST_ACTION_TIMEOUT_MS = 2_500L
        private const val LONG_POLL_MS = 25_000L
    }
}
