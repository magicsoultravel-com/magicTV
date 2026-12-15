package com.magictv.app

import android.annotation.SuppressLint
import android.app.Activity
import android.graphics.Color
import android.net.ConnectivityManager
import android.net.Network
import android.net.NetworkCapabilities
import android.net.NetworkRequest
import android.os.Build
import android.os.Bundle
import android.view.Gravity
import android.view.View
import android.view.WindowManager
import android.webkit.JavascriptInterface
import android.webkit.WebView
import android.widget.LinearLayout
import android.widget.TextView
import java.util.concurrent.atomic.AtomicInteger

/**
 * Single-activity shell for both flavors. [BuildConfig.FLAVOR] decides the
 * role at runtime (`display` TV / `remote` phone), mirroring the web app's
 * `?role=` parameter — the two APKs differ by flavor, not by code path
 * duplication.
 *
 * Display: starts [LinkServer] on 8765 (assets + /pair /action /state),
 * advertises mDNS, shows the pairing PIN overlay until a phone pairs.
 * Remote: loads the local assets, discovers the TV via NSD, pushes the
 * endpoint into JS. Both: WebView + MagicTvNative bridge.
 */
class MainActivity : Activity() {

    private lateinit var webView: WebView
    private var server: LinkServer? = null
    private var pairing: PairingStore? = null
    private var nsd: NsdDiscovery? = null
    private var pinOverlay: View? = null
    private var connectivityCallback: ConnectivityManager.NetworkCallback? = null
    private val seq = AtomicInteger(0)
    @Volatile private var latestSnapshot: String = EMPTY_SNAPSHOT

    private val isDisplay: Boolean get() = BuildConfig.FLAVOR == "display"
    private val role: String get() = if (isDisplay) "display" else "remote"

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)

        webView = WebView(this).apply {
            layoutParams = android.widget.FrameLayout.LayoutParams(
                android.widget.FrameLayout.LayoutParams.MATCH_PARENT,
                android.widget.FrameLayout.LayoutParams.MATCH_PARENT
            )
            setBackgroundColor(Color.BLACK)
        }
        WebShellKit.configure(this, webView)

        val bridge = NativeBridge(
            onActionResult = { requestId, ok, snapshotJson ->
                latestSnapshot = snapshotJson
                seq.incrementAndGet()
                server?.completeAction(requestId, ok, snapshotJson)
                notifyStateWaiters()
            },
            onStateChanged = { snapshotJson ->
                latestSnapshot = snapshotJson
                seq.incrementAndGet()
                notifyStateWaiters()
            },
            endpointProvider = { storedEndpointBase() },
            onEndpointSet = { host, port -> pushEndpoint(host, port) }
        )
        webView.addJavascriptInterface(bridge, "MagicTvNative")

        val root = android.widget.FrameLayout(this).apply {
            addView(webView)
        }
        setContentView(root)

        if (isDisplay) startDisplayMode(root) else startRemoteMode()
        loadApp()
    }

    // -- display (TV) -------------------------------------------------------

    private fun startDisplayMode(root: android.widget.FrameLayout) {
        val store = PairingStore(this)
        pairing = store
        if (!store.pinIsFresh()) store.regeneratePin()

        val srv = LinkServer(
            assets = assets,
            pairing = store,
            actionHandler = { body, requestId -> handleActionFromServer(body, requestId) },
            snapshotProvider = { latestSnapshot },
            seqProvider = { seq.get() },
            onStateChanged = { listener -> stateListeners.add(listener) }
        )
        server = srv
        if (srv.start(LinkServer.PORT)) {
            LinkHttpService.start(this)
            val nm = NsdDiscovery(this)
            nsd = nm
            nm.register(BuildConfig.APPLICATION_ID.substringAfterLast('.') + "-magictv", LinkServer.PORT)
            showPinOverlay(root, store)
        } else {
            showPinOverlay(root, store, error = "Link server failed to start (port ${LinkServer.PORT} busy?)")
        }
    }

    private fun showPinOverlay(parent: android.view.ViewGroup, store: PairingStore, error: String? = null) {
        val pin = store.currentPin()
        val overlay = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            gravity = Gravity.CENTER
            setBackgroundColor(Color.parseColor("#B3000000"))
            layoutParams = android.widget.FrameLayout.LayoutParams(
                android.widget.FrameLayout.LayoutParams.WRAP_CONTENT,
                android.widget.FrameLayout.LayoutParams.WRAP_CONTENT,
                Gravity.BOTTOM or Gravity.END
            )
            setPadding(48, 32, 48, 32)
        }
        val title = TextView(this).apply {
            text = "magicTV phone remote"
            setTextColor(Color.WHITE)
            textSize = 18f
        }
        val pinView = TextView(this).apply {
            text = "PIN  $pin"
            setTextColor(Color.parseColor("#00FF88"))
            textSize = 36f
            letterSpacing = 0.2f
        }
        val hint = TextView(this).apply {
            text = if (error != null) error else "Enter this PIN in the phone app to pair"
            setTextColor(Color.parseColor("#FF00FF"))
            textSize = 14f
        }
        overlay.addView(title)
        overlay.addView(pinView)
        overlay.addView(hint)
        parent.addView(overlay)
        pinOverlay = overlay
        // Fade out once paired (first successful /pair); simple timer-based:
        // hidden after any state change with a real channel, re-shown never.
        overlay.postDelayed({
            if (!store.pinIsFresh()) overlay.visibility = View.GONE
        }, PIN_OVERLAY_AUTOHIDE_MS)
    }

    private val stateListeners = mutableListOf<() -> Unit>()

    private fun notifyStateWaiters() {
        synchronized(stateListeners) {
            stateListeners.forEach { runCatching { it() } }
        }
    }

    /** Server thread → WebView thread → JS dispatch → bridge result (lane). */
    private fun handleActionFromServer(body: String) {
        runOnUiThread {
            val js = "window.MagicTvRemoteLink && window.MagicTvRemoteLink.handleRemoteMessage(${WebShellKit.jsString(body)})"
            webView.evaluateJavascript(js, null)
        }
    }

    /** Server thread → WebView thread with explicit lane id. */
    private fun handleActionFromServer(body: String, requestId: String) {
        runOnUiThread {
            val js = "window.MagicTvRemoteLink && window.MagicTvRemoteLink.handleRemoteMessage(${WebShellKit.jsString(body)}, ${WebShellKit.jsString(requestId)})"
            webView.evaluateJavascript(js, null)
        }
    }

    // -- remote (phone) -----------------------------------------------------

    private fun startRemoteMode() {
        val nm = NsdDiscovery(this)
        nsd = nm
        nm.discover { host, port -> pushEndpoint(host, port) }
        registerNetworkWatcher()
    }

    private fun registerNetworkWatcher() {
        val cm = getSystemService(ConnectivityManager::class.java) ?: return
        val request = NetworkRequest.Builder()
            .addCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET)
            .build()
        val callback = object : ConnectivityManager.NetworkCallback() {
            override fun onAvailable(network: Network) {
                // Roaming between APs lands here — retry discovery + poll.
                nsd?.discover { host, port -> pushEndpoint(host, port) }
                webView.postDelayed({ wakePhonePoll() }, 300)
            }
            override fun onLost(network: Network) {
                Log.d(TAG, "network lost")
            }
        }
        connectivityCallback = callback
        runCatching { cm.registerNetworkCallback(request, callback) }
    }

    private fun wakePhonePoll() {
        webView.evaluateJavascript("window.MagicTvRemoteLink && window.MagicTvRemoteLink.wake && window.MagicTvRemoteLink.wake()", null)
    }

    private fun storedEndpointBase(): String {
        val prefs = getSharedPreferences("magictv_remote", MODE_PRIVATE)
        val host = prefs.getString("host", "") ?: ""
        val port = prefs.getInt("port", 0)
        return if (host.isNotBlank() && port > 0) "http://$host:$port" else ""
    }

    private fun pushEndpoint(host: String, port: Int) {
        if (host.isBlank() || port <= 0) return
        getSharedPreferences("magictv_remote", MODE_PRIVATE)
            .edit().putString("host", host).putInt("port", port).apply()
        Log.d(TAG, "TV endpoint $host:$port")
        webView.post {
            webView.evaluateJavascript(
                "window.MagicTvRemoteLink && window.MagicTvRemoteLink.setEndpoint && window.MagicTvRemoteLink.setEndpoint(${WebShellKit.jsString(host)}, $port)",
                null
            )
        }
    }

    // -- shared -------------------------------------------------------------

    private fun loadApp() {
        val url = "http://127.0.0.1:${LinkServer.PORT}/index.html?role=$role"
        Log.d(TAG, "loading $url (flavor=${BuildConfig.FLAVOR})")
        if (isDisplay) {
            webView.loadUrl(url)
        } else {
            // Remote flavor has no server; serve assets via loadUrl on the
            // phone's own loopback server started lazily below.
            ensureLocalAssetServer()
            webView.loadUrl(url)
        }
        // Push real version into JS once the page (and bridge) are ready.
        webView.postDelayed({
            webView.evaluateJavascript(
                "window.MagicTvRemoteLink && window.MagicTvRemoteLink.setAppVersion && window.MagicTvRemoteLink.setAppVersion(${WebShellKit.jsString(BuildConfig.VERSION_NAME)})",
                null
            )
            if (!isDisplay) {
                val base = storedEndpointBase()
                if (base.isNotBlank()) {
                    val host = base.removePrefix("http://").substringBefore(":")
                    val port = base.substringAfterLast(":").toIntOrNull() ?: 0
                    if (port > 0) pushEndpoint(host, port)
                }
            }
        }, PAGE_READY_DELAY_MS)
    }

    private var localAssetServer: LinkServer? = null

    private fun ensureLocalAssetServer() {
        if (localAssetServer != null) return
        // Remote flavor: same embedded server, assets only (no /pair needed,
        // but harmless). Pairing store unused on this side.
        val srv = LinkServer(
            assets = assets,
            pairing = PairingStore(this),
            actionHandler = { _, _ -> /* unused */ },
            snapshotProvider = { EMPTY_SNAPSHOT },
            seqProvider = { 0 },
            onStateChanged = { }
        )
        localAssetServer = srv
        srv.start(LinkServer.PORT)
    }

    override fun onDestroy() {
        connectivityCallback?.let { cb ->
            runCatching { getSystemService(ConnectivityManager::class.java)?.unregisterNetworkCallback(cb) }
        }
        nsd?.releaseAll()
        server?.stop()
        localAssetServer?.stop()
        webView.removeJavascriptInterface("MagicTvNative")
        webView.destroy()
        super.onDestroy()
    }

    @Deprecated("Deprecated in Java")
    override fun onBackPressed() {
        if (webView.canGoBack()) webView.goBack() else super.onBackPressed()
    }

    companion object {
        private const val TAG = "MagicTvMain"
        private const val PIN_OVERLAY_AUTOHIDE_MS = 10 * 60 * 1000L
        private const val PAGE_READY_DELAY_MS = 1200L
        private const val EMPTY_SNAPSHOT =
            """{"v":1,"type":"state","seq":0,"appVersion":"","statusSlotId":"center","masterVolume":0.85,"muteAll":false,"slots":{}}"""
    }
}
