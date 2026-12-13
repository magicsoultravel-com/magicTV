package com.magictv.app

import android.content.Context
import android.net.nsd.NsdManager
import android.net.nsd.NsdServiceInfo
import android.net.wifi.WifiManager
import java.net.InetAddress
import java.util.concurrent.Executors
import java.util.concurrent.ScheduledExecutorService
import java.util.concurrent.TimeUnit

/**
 * mDNS discovery of the stationary TV from the roaming phone.
 *
 * TV registers `_magictv._tcp` on port 8765 (see LinkServerActivity in the
 * display flavor); the phone discovers it, resolves the host, and pushes
 * the endpoint into the page via the MagicTvNative bridge. Manual IP entry
 * in the page's pair bar remains the fallback when mDNS is unavailable
 * (AP isolation, some routers).
 */
class NsdDiscovery(private val context: Context) {
    private val nsdManager =
        context.getSystemService(Context.NSD_SERVICE) as? NsdManager
    private var registrationListener: NsdManager.RegistrationListener? = null
    private var discoveryListener: NsdManager.DiscoveryListener? = null

    // Android drops incoming mDNS multicast unless the app holds a
    // MulticastLock — without it, registration/discovery silently see
    // nothing on many devices (the original "discovery never fires" bug).
    private var multicastLock: WifiManager.MulticastLock? = null

    private fun acquireMulticastLock() {
        if (multicastLock?.isHeld == true) return
        val wifi = context.getSystemService(Context.WIFI_SERVICE) as? WifiManager ?: return
        multicastLock = wifi.createMulticastLock("magictv-mdns").apply {
            setReferenceCounted(false)
            acquire()
        }
        Log.d(TAG, "multicast lock acquired")
    }

    private fun releaseMulticastLock() {
        runCatching {
            if (multicastLock?.isHeld == true) multicastLock?.release()
        }
        multicastLock = null
    }

    // Owning side holds the lock for the app's lifetime: registration
    // (display) and an active discovery session (remote) both set this;
    // only unregister()/releaseAll() clears it.
    @Volatile private var lockOwnerActive = false

    // Periodic re-discovery while a resolve keeps failing / nothing was
    // found: Android 10 NSD drops resolves aggressively (error 2/3) and
    // a one-shot discovery never recovers on its own.
    private var retryExecutor: ScheduledExecutorService? = null
    @Volatile private var retryTask: (() -> Unit)? = null
    @Volatile private var resolved = false

    private fun startRetryLoop(task: () -> Unit) {
        stopRetryLoop()
        retryTask = task
        resolved = false
        val exec = Executors.newSingleThreadScheduledExecutor { r ->
            Thread(r, "magictv-nsd-retry").apply { isDaemon = true }
        }
        retryExecutor = exec
        exec.scheduleWithFixedDelay({
            if (!resolved) runCatching { retryTask?.invoke() }
        }, RETRY_INTERVAL_MS, RETRY_INTERVAL_MS, TimeUnit.MILLISECONDS)
    }

    private fun stopRetryLoop() {
        retryTask = null
        runCatching { retryExecutor?.shutdownNow() }
        retryExecutor = null
    }

    /** Display side: advertise this device as a magicTV screen. */
    fun register(serviceName: String, port: Int) {
        val manager = nsdManager ?: return
        lockOwnerActive = true
        acquireMulticastLock()
        unregister()
        val listener = object : NsdManager.RegistrationListener {
            override fun onServiceRegistered(info: NsdServiceInfo) {
                Log.d(TAG, "registered ${info.serviceName} :${info.port}")
            }
            override fun onRegistrationFailed(info: NsdServiceInfo, code: Int) {
                Log.e(TAG, "registration failed code=$code")
            }
            override fun onServiceUnregistered(info: NsdServiceInfo) {
                Log.d(TAG, "unregistered ${info.serviceName}")
            }
            override fun onUnregistrationFailed(info: NsdServiceInfo, code: Int) {
                Log.e(TAG, "unregistration failed code=$code")
            }
        }
        registrationListener = listener
        val service = NsdServiceInfo().apply {
            this.serviceName = serviceName
            serviceType = SERVICE_TYPE
            this.port = port
        }
        try {
            manager.registerService(service, NsdManager.PROTOCOL_DNS_SD, listener)
        } catch (e: Exception) {
            Log.e(TAG, "registerService failed", e)
        }
    }

    /** Remote side: find a magicTV screen and report host/port. */
    fun discover(onFound: (host: String, port: Int) -> Unit) {
        val manager = nsdManager ?: return
        lockOwnerActive = true
        acquireMulticastLock()
        stopDiscoveryInternal()
        val listener = object : NsdManager.DiscoveryListener {
            override fun onDiscoveryStarted(type: String) {
                Log.d(TAG, "discovery started $type")
            }
            override fun onDiscoveryStopped(type: String) {
                Log.d(TAG, "discovery stopped $type")
            }
            override fun onStartDiscoveryFailed(type: String, code: Int) {
                Log.e(TAG, "start discovery failed code=$code")
            }
            override fun onStopDiscoveryFailed(type: String, code: Int) {
                Log.e(TAG, "stop discovery failed code=$code")
            }
            override fun onServiceFound(service: NsdServiceInfo) {
                Log.d(TAG, "found ${service.serviceName}, resolving…")
                manager.resolveService(service, object : NsdManager.ResolveListener {
                    override fun onResolveFailed(info: NsdServiceInfo, code: Int) {
                        // Expected on flaky Wi-Fi (codes 2=internal, 3=already
                        // active): the retry loop below re-discovers.
                        Log.d(TAG, "resolve failed code=$code for ${info.serviceName} — will retry")
                    }
                    override fun onServiceResolved(info: NsdServiceInfo) {
                        // getHostAddresses() needs API 34+ (Tiramisu ext.):
                        // fall back to the classic single host pre-34.
                        val addr: InetAddress? =
                            if (android.os.Build.VERSION.SDK_INT >= 34) {
                                info.hostAddresses.firstOrNull { it.isIpv4Or6Literal() } ?: info.host
                            } else {
                                @Suppress("DEPRECATION")
                                info.host
                            }
                        if (addr != null && info.port > 0) {
                            resolved = true
                            stopRetryLoop()
                            Log.d(TAG, "resolved ${info.serviceName} -> ${addr.hostAddress}:${info.port}")
                            onFound(addr.hostAddress ?: return, info.port)
                        }
                    }
                })
            }
            override fun onServiceLost(service: NsdServiceInfo) {
                Log.d(TAG, "lost ${service.serviceName}")
            }
        }
        discoveryListener = listener
        try {
            manager.discoverServices(SERVICE_TYPE, NsdManager.PROTOCOL_DNS_SD, listener)
        } catch (e: Exception) {
            Log.e(TAG, "discoverServices failed", e)
        }
        // Keep re-trying until something resolves (or discovery is stopped
        // externally via stopDiscovery()).
        startRetryLoop { discoverOnce(onFound) }
    }

    /** One discovery attempt from the retry loop (no loop restart). */
    private fun discoverOnce(onFound: (host: String, port: Int) -> Unit) {
        if (resolved) return
        val manager = nsdManager ?: return
        discoveryListener?.let { runCatching { manager.stopServiceDiscovery(it) } }
        val listener = object : NsdManager.DiscoveryListener {
            override fun onDiscoveryStarted(type: String) {}
            override fun onDiscoveryStopped(type: String) {}
            override fun onStartDiscoveryFailed(type: String, code: Int) {}
            override fun onStopDiscoveryFailed(type: String, code: Int) {}
            override fun onServiceLost(service: NsdServiceInfo) {}
            override fun onServiceFound(service: NsdServiceInfo) {
                manager.resolveService(service, object : NsdManager.ResolveListener {
                    override fun onResolveFailed(info: NsdServiceInfo, code: Int) {}
                    override fun onServiceResolved(info: NsdServiceInfo) {
                        val addr: InetAddress? =
                            if (android.os.Build.VERSION.SDK_INT >= 34) {
                                info.hostAddresses.firstOrNull { it.isIpv4Or6Literal() } ?: info.host
                            } else {
                                @Suppress("DEPRECATION")
                                info.host
                            }
                        if (addr != null && info.port > 0) {
                            resolved = true
                            stopRetryLoop()
                            onFound(addr.hostAddress ?: return, info.port)
                        }
                    }
                })
            }
        }
        discoveryListener = listener
        runCatching { manager.discoverServices(SERVICE_TYPE, NsdManager.PROTOCOL_DNS_SD, listener) }
    }

    /** Stop discovery without touching the multicast lock. */
    private fun stopDiscoveryInternal() {
        val listener = discoveryListener
        discoveryListener = null
        if (listener != null) runCatching { nsdManager?.stopServiceDiscovery(listener) }
    }

    fun stopDiscovery() {
        stopRetryLoop()
        resolved = false
        lockOwnerActive = false
        stopDiscoveryInternal()
        releaseMulticastLock()
    }

    fun unregister() {
        stopRetryLoop()
        val listener = registrationListener
        registrationListener = null
        if (listener != null) runCatching { nsdManager?.unregisterService(listener) }
        releaseMulticastLock()
        lockOwnerActive = false
    }

    /** Full teardown (Activity destroy): discovery + registration + lock. */
    fun releaseAll() {
        stopDiscovery()
        unregister()
    }

    private fun InetAddress.isIpv4Or6Literal(): Boolean =
        hostAddress?.contains(':') == true || hostAddress?.contains('.') == true

    companion object {
        private const val TAG = "MagicTvNsd"
        const val SERVICE_TYPE = "_magictv._tcp."
        const val DEFAULT_NAME = "magicTV"
        private const val RETRY_INTERVAL_MS = 5_000L
    }
}
