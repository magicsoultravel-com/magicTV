package com.magictv.app

import android.webkit.JavascriptInterface
import org.json.JSONObject

/**
 * JS → native surface (window.MagicTvNative). Kept tiny and explicit:
 *
 *  - onActionResult(requestId, ok, snapshotJson): TV side — completes the
 *    pending /action HTTP response lane in LinkServer.
 *  - onRemoteStateChanged(snapshotJson): TV side — wakes long-poll waiters.
 *  - getLinkBaseUrl(): remote side — manual/stored endpoint lookup.
 *  - setEndpoint(host, port): remote side — NSD discovery pushes target.
 *
 * Everything here runs on the WebView's JavaBridge thread; implementations
 * must only touch thread-safe state (volatile fields, queues).
 */
class NativeBridge(
    private val onActionResult: (requestId: String, ok: Boolean, snapshotJson: String) -> Unit,
    private val onStateChanged: (snapshotJson: String) -> Unit,
    private val endpointProvider: () -> String,
    private val onEndpointSet: ((host: String, port: Int) -> Unit)? = null
) {
    @JavascriptInterface
    fun onActionResult(requestId: String, ok: Boolean, snapshotJson: String) {
        onActionResult(requestId, ok, snapshotJson)
    }

    /** Back-compat shim for older JS payloads without a request id. */
    @JavascriptInterface
    fun onActionResultLegacy(ok: Boolean, snapshotJson: String) {
        onActionResult("", ok, snapshotJson)
    }

    @JavascriptInterface
    fun onRemoteStateChanged(snapshotJson: String) {
        onStateChanged(snapshotJson)
    }

    @JavascriptInterface
    fun getLinkBaseUrl(): String = endpointProvider()

    @JavascriptInterface
    fun setEndpoint(host: String, port: Int) {
        onEndpointSet?.invoke(host, port)
    }

    @JavascriptInterface
    fun getAppVersion(): String = BuildConfig.VERSION_NAME

    /** Snapshot `appVersion` so the phone can show “TV app vX”. */
    @JavascriptInterface
    fun appVersionJson(): String = JSONObject().put("version", BuildConfig.VERSION_NAME).toString()
}
