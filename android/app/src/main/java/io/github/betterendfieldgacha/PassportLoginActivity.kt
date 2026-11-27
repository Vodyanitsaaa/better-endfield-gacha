package io.github.betterendfieldgacha

import android.annotation.SuppressLint
import android.content.Intent
import android.graphics.Color
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.util.TypedValue
import android.view.Gravity
import android.view.ViewGroup
import android.webkit.CookieManager
import android.webkit.WebResourceRequest
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.Button
import android.widget.LinearLayout
import android.widget.TextView
import androidx.activity.OnBackPressedCallback
import androidx.appcompat.app.AppCompatActivity
import okhttp3.OkHttpClient
import okhttp3.Request
import org.json.JSONObject
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean

class PassportLoginActivity : AppCompatActivity() {
    private lateinit var webView: WebView
    private val executor = Executors.newSingleThreadExecutor()
    private val mainHandler = Handler(Looper.getMainLooper())
    private val finishedWithToken = AtomicBoolean(false)
    private var lastProbedCookie = ""
    private val cookiePollRunnable = object : Runnable {
        override fun run() {
            if (!finishedWithToken.get() && !isFinishing) {
                probeHyTokenIfCookieChanged()
                mainHandler.postDelayed(this, 1200L)
            }
        }
    }
    private val client = OkHttpClient.Builder()
        .connectTimeout(15, TimeUnit.SECONDS)
        .readTimeout(15, TimeUnit.SECONDS)
        .build()

    private var loginUrl = "https://user.hypergryph.com/"
    private var tokenUrl = "https://web-api.hypergryph.com/account/info/hg"

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)

        val provider = intent.getStringExtra(EXTRA_PROVIDER) ?: "hypergryph"
        if (provider == "gryphline") {
            loginUrl = "https://user.gryphline.com/"
            tokenUrl = "https://web-api.gryphline.com/cookie_store/account_token"
        }

        val root = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setBackgroundColor(Color.WHITE)
            layoutParams = ViewGroup.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT,
            )
        }

        val dp8 = dp(8)
        val dp12 = dp(12)
        val bar = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            setBackgroundColor(Color.parseColor("#F5F6F8"))
            setPadding(dp12, dp8, dp12, dp8)
        }

        val title = TextView(this).apply {
            text = "登录鹰角通行证（仅本地提取）"
            setTextColor(Color.parseColor("#14191E"))
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 14f)
            layoutParams = LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f)
        }

        val extractBtn = Button(this).apply {
            text = "我已登录"
            setOnClickListener { probeHyToken() }
        }

        val cancelBtn = Button(this).apply {
            text = "取消"
            setOnClickListener {
                setResult(RESULT_CANCELED)
                finish()
            }
        }

        bar.addView(title)
        bar.addView(extractBtn)
        bar.addView(cancelBtn)

        webView = WebView(this).apply {
            layoutParams = LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                0,
                1f,
            )
            settings.javaScriptEnabled = true
            settings.domStorageEnabled = true
            settings.allowFileAccess = false
            settings.allowContentAccess = false
        }

        val cm = CookieManager.getInstance()
        cm.setAcceptCookie(true)
        cm.setAcceptThirdPartyCookies(webView, true)

        webView.webViewClient = object : WebViewClient() {
            override fun shouldOverrideUrlLoading(view: WebView?, request: WebResourceRequest?): Boolean {
                val url = request?.url?.toString() ?: return true
                return !url.startsWith("https://")
            }

            override fun onPageFinished(view: WebView?, url: String?) {
                super.onPageFinished(view, url)
                if (url != null && url.startsWith(loginUrl)) {
                    probeHyToken()
                }
            }
        }

        root.addView(bar)
        root.addView(webView)
        setContentView(root)

        onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() {
                if (webView.canGoBack()) {
                    webView.goBack()
                } else {
                    setResult(RESULT_CANCELED)
                    finish()
                }
            }
        })

        webView.loadUrl(loginUrl)
        mainHandler.postDelayed(cookiePollRunnable, 1500L)
    }

    private fun currentCookieHeader(): String {
        val cm = CookieManager.getInstance()
        cm.flush()
        val cookieForApi = cm.getCookie(tokenUrl) ?: ""
        val cookieForLogin = cm.getCookie(loginUrl) ?: ""
        return listOf(cookieForApi, cookieForLogin)
            .filter { it.isNotBlank() }
            .distinct()
            .joinToString("; ")
    }

    private fun probeHyTokenIfCookieChanged() {
        val cookieHeader = currentCookieHeader()
        if (cookieHeader.isBlank() || cookieHeader == lastProbedCookie) return
        lastProbedCookie = cookieHeader
        probeHyToken(cookieHeader)
    }

    private fun probeHyToken(explicitCookie: String? = null) {
        if (finishedWithToken.get()) return
        val cookieHeader = explicitCookie ?: currentCookieHeader()
        if (cookieHeader.isBlank()) return

        val ua = webView.settings.userAgentString
        val origin = loginUrl.trimEnd('/')
        executor.execute {
            try {
                val req = Request.Builder()
                    .url(tokenUrl)
                    .get()
                    .header("Cookie", cookieHeader)
                    .header("Origin", origin)
                    .header("Referer", loginUrl)
                    .header("User-Agent", ua)
                    .build()
                client.newCall(req).execute().use { res ->
                    if (!res.isSuccessful) return@execute
                    val body = res.body?.string() ?: return@execute
                    val json = JSONObject(body)
                    val data = json.optJSONObject("data")
                    val content = data?.optString("content")?.takeIf { it.isNotBlank() }
                        ?: data?.optString("token")?.takeIf { it.isNotBlank() }
                        ?: json.optString("content").takeIf { it.isNotBlank() }
                        ?: return@execute
                    if (finishedWithToken.compareAndSet(false, true)) {
                        runOnUiThread {
                            val out = Intent().putExtra(EXTRA_HYTOKEN, content)
                            setResult(RESULT_OK, out)
                            finish()
                        }
                    }
                }
            } catch (_: Exception) {
                // 尚未登录或网络波动时静默等待用户完成操作
            }
        }
    }

    private fun dp(value: Int): Int {
        return TypedValue.applyDimension(
            TypedValue.COMPLEX_UNIT_DIP,
            value.toFloat(),
            resources.displayMetrics,
        ).toInt()
    }

    override fun onDestroy() {
        mainHandler.removeCallbacks(cookiePollRunnable)
        executor.shutdownNow()
        webView.destroy()
        super.onDestroy()
    }

    companion object {
        const val EXTRA_PROVIDER = "provider"
        const val EXTRA_HYTOKEN = "hytoken"
    }
}
