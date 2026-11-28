package io.github.betterendfieldgacha

import android.annotation.SuppressLint
import android.content.Intent
import android.net.Uri
import android.os.Bundle
import android.util.Base64
import android.webkit.JavascriptInterface
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.activity.OnBackPressedCallback
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AppCompatActivity
import androidx.core.content.FileProvider
import androidx.webkit.WebViewAssetLoader
import okhttp3.MediaType.Companion.toMediaTypeOrNull
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit

class MainActivity : AppCompatActivity() {
    private lateinit var webView: WebView
    private lateinit var vaultStore: BegVaultStore
    private lateinit var updateManager: BegUpdateManager
    private val executor = Executors.newCachedThreadPool()
    private val httpClient = OkHttpClient.Builder()
        .connectTimeout(20, TimeUnit.SECONDS)
        .readTimeout(20, TimeUnit.SECONDS)
        .writeTimeout(20, TimeUnit.SECONDS)
        .build()

    private var fileChooserCallback: ValueCallback<Array<Uri>>? = null
    private var pendingLoginReqId: String? = null

    private val fileChooserLauncher = registerForActivityResult(
        ActivityResultContracts.StartActivityForResult(),
    ) { result ->
        val cb = fileChooserCallback
        fileChooserCallback = null
        if (cb == null) return@registerForActivityResult
        if (result.resultCode == RESULT_OK) {
            val data = result.data
            val uris = WebChromeClient.FileChooserParams.parseResult(result.resultCode, data)
            if (uris != null) {
                cb.onReceiveValue(uris)
                return@registerForActivityResult
            }
            val single = data?.data
            if (single != null) {
                cb.onReceiveValue(arrayOf(single))
                return@registerForActivityResult
            }
        }
        cb.onReceiveValue(null)
    }

    private val passportLoginLauncher = registerForActivityResult(
        ActivityResultContracts.StartActivityForResult(),
    ) { result ->
        val reqId = pendingLoginReqId
        pendingLoginReqId = null
        if (reqId == null) return@registerForActivityResult
        val token = if (result.resultCode == RESULT_OK) {
            result.data?.getStringExtra(PassportLoginActivity.EXTRA_HYTOKEN)
        } else {
            null
        }
        val payload = JSONObject().apply {
            put("ok", true)
            put("data", token ?: JSONObject.NULL)
        }
        deliverCallback(reqId, payload.toString())
    }

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        vaultStore = BegVaultStore(this)
        updateManager = BegUpdateManager(this)

        val assetLoader = WebViewAssetLoader.Builder()
            .addPathHandler("/", WebViewAssetLoader.AssetsPathHandler(this))
            .build()

        webView = WebView(this).apply {
            settings.javaScriptEnabled = true
            settings.domStorageEnabled = true
            settings.allowFileAccess = false
            settings.allowContentAccess = false
            settings.mediaPlaybackRequiresUserGesture = false
            overScrollMode = WebView.OVER_SCROLL_NEVER
        }

        webView.addJavascriptInterface(NativeBridge(), "BegNativeAndroid")

        webView.webViewClient = object : WebViewClient() {
            override fun shouldInterceptRequest(
                view: WebView?,
                request: WebResourceRequest?,
            ): WebResourceResponse? {
                val uri = request?.url ?: return null
                return updateManager.interceptMediaRequest(uri) ?: assetLoader.shouldInterceptRequest(uri)
            }

            override fun shouldOverrideUrlLoading(view: WebView?, request: WebResourceRequest?): Boolean {
                val url = request?.url?.toString() ?: return true
                return !url.startsWith(APP_ORIGIN_PREFIX)
            }
        }

        webView.webChromeClient = object : WebChromeClient() {
            override fun onShowFileChooser(
                webView: WebView?,
                filePathCallback: ValueCallback<Array<Uri>>?,
                fileChooserParams: FileChooserParams?,
            ): Boolean {
                this@MainActivity.fileChooserCallback?.onReceiveValue(null)
                this@MainActivity.fileChooserCallback = filePathCallback
                return try {
                    val acceptTypes = fileChooserParams?.acceptTypes ?: emptyArray()
                    val intent = fileChooserParams?.createIntent() ?: Intent(Intent.ACTION_GET_CONTENT).apply {
                        addCategory(Intent.CATEGORY_OPENABLE)
                        type = "*/*"
                    }
                    if (acceptTypes.any { it.contains("json", ignoreCase = true) || it.contains("zip", ignoreCase = true) }) {
                        intent.type = "*/*"
                    }
                    fileChooserLauncher.launch(intent)
                    true
                } catch (_: Exception) {
                    this@MainActivity.fileChooserCallback = null
                    filePathCallback?.onReceiveValue(null)
                    false
                }
            }
        }

        setContentView(webView)

        onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() {
                if (webView.canGoBack()) {
                    webView.goBack()
                } else {
                    finish()
                }
            }
        })

        webView.loadUrl("${APP_ORIGIN_PREFIX}index.html")
    }

    private fun deliverCallback(reqId: String, resultJson: String) {
        val js = "window.__begNativeCallback && window.__begNativeCallback(${JSONObject.quote(reqId)}, ${JSONObject.quote(resultJson)})"
        webView.post {
            webView.evaluateJavascript(js, null)
        }
    }

    private fun deliverError(reqId: String, message: String) {
        val json = JSONObject().apply {
            put("ok", false)
            put("error", message)
        }
        deliverCallback(reqId, json.toString())
    }

    private fun deliverOk(reqId: String, data: Any?) {
        val json = JSONObject().apply {
            put("ok", true)
            put("data", data ?: JSONObject.NULL)
        }
        deliverCallback(reqId, json.toString())
    }

    inner class NativeBridge {
        @JavascriptInterface
        fun postRequest(reqId: String, action: String, payloadJson: String) {
            val payload = try {
                if (payloadJson.isBlank()) JSONObject() else JSONObject(payloadJson)
            } catch (_: Exception) {
                deliverError(reqId, "请求参数 JSON 格式非法")
                return
            }

            if (action == "openPassportLogin") {
                runOnUiThread {
                    if (pendingLoginReqId != null) {
                        deliverError(reqId, "已有通行证登录窗口正在打开")
                        return@runOnUiThread
                    }
                    pendingLoginReqId = reqId
                    val provider = payload.optString("provider", "hypergryph")
                    val intent = Intent(this@MainActivity, PassportLoginActivity::class.java)
                        .putExtra(PassportLoginActivity.EXTRA_PROVIDER, provider)
                    passportLoginLauncher.launch(intent)
                }
                return
            }

            executor.execute {
                try {
                    when (action) {
                        "httpFetch" -> handleHttpFetch(reqId, payload)
                        "httpFetchBytes" -> handleHttpFetchBytes(reqId, payload)
                        "loadSnapshot" -> handleLoadSnapshot(reqId)
                        "saveSnapshot" -> handleSaveSnapshot(reqId, payload)
                        "vaultReadAll" -> deliverOk(reqId, vaultStore.readAll())
                        "vaultWriteAll" -> {
                            val entries = payload.optJSONArray("entries") ?: JSONArray()
                            vaultStore.writeAll(entries)
                            deliverOk(reqId, null)
                        }
                        "vaultClearAll" -> {
                            vaultStore.clearAll()
                            deliverOk(reqId, null)
                        }
                        "updateReadState" -> deliverOk(reqId, updateManager.readState())
                        "updateWriteSettings" -> {
                            updateManager.writeSettings(payload.optString("settingsJson", "{}"))
                            deliverOk(reqId, null)
                        }
                        "mediaWriteOverrides" -> {
                            val files = payload.optJSONArray("files") ?: JSONArray()
                            val delta = payload.optString("deltaManifestJson", "{}")
                            updateManager.writeMediaOverrides(files, delta)
                            deliverOk(reqId, null)
                        }
                        "mediaWriteRemoteUpMap" -> {
                            updateManager.writeRemoteUpMap(payload.optString("remoteUpMapJson", "{}"))
                            deliverOk(reqId, null)
                        }
                        "mediaImportZip" -> {
                            val res = updateManager.importMediaZip(payload.optString("zipBase64", ""))
                            deliverOk(reqId, res)
                        }
                        "downloadAndStageApk" -> {
                            val ua = "better-endfield-gacha-android/0.1.0"
                            val res = updateManager.downloadAndStageApk(httpClient, ua, payload)
                            deliverOk(reqId, res)
                        }
                        "installStagedApk" -> {
                            val ver = payload.optString("version", "")
                            runOnUiThread {
                                try {
                                    val res = updateManager.installStagedApk(this@MainActivity, ver)
                                    deliverOk(reqId, res)
                                } catch (e: Exception) {
                                    deliverError(reqId, e.message ?: "无法调起安装包")
                                }
                            }
                        }
                        "openReleasePage" -> {
                            val url = payload.optString("url", "")
                            runOnUiThread {
                                deliverOk(reqId, updateManager.openReleasePage(this@MainActivity, url))
                            }
                        }
                        "shareExportFile" -> handleShareExportFile(reqId, payload)
                        else -> deliverError(reqId, "未知原生动作：$action")
                    }
                } catch (e: Exception) {
                    deliverError(reqId, e.message ?: "原生执行异常")
                }
            }
        }
    }

    private fun isAllowedHttpUrl(urlStr: String): Boolean {
        val parsed = Uri.parse(urlStr)
        val host = parsed.host?.lowercase() ?: return false
        if (parsed.scheme == "https" && host in ALLOWED_API_HOSTS) return true
        return updateManager.isAllowedUpdateUrl(urlStr)
    }

    private fun handleHttpFetch(reqId: String, payload: JSONObject) {
        val urlStr = payload.optString("url", "")
        if (!isAllowedHttpUrl(urlStr)) {
            val host = Uri.parse(urlStr).host?.lowercase() ?: ""
            deliverError(reqId, "拦截非白名单网络请求：$host")
            return
        }

        val method = payload.optString("method", "GET").uppercase()
        val headersJson = payload.optJSONObject("headers")
        val bodyStr = if (payload.has("body") && !payload.isNull("body")) payload.optString("body") else null
        val contentType = headersJson?.optString("Content-Type")?.takeIf { it.isNotBlank() }
            ?: "application/json; charset=utf-8"

        val reqBody = when {
            bodyStr != null -> bodyStr.toRequestBody(contentType.toMediaTypeOrNull())
            method == "POST" || method == "PUT" || method == "PATCH" -> "".toRequestBody(null)
            else -> null
        }

        val builder = Request.Builder().url(urlStr).method(method, reqBody)
        if (headersJson != null) {
            val keys = headersJson.keys()
            while (keys.hasNext()) {
                val k = keys.next()
                builder.header(k, headersJson.optString(k, ""))
            }
        }

        httpClient.newCall(builder.build()).execute().use { res ->
            val resHeaders = JSONObject()
            for (name in res.headers.names()) {
                resHeaders.put(name, res.header(name) ?: "")
            }
            val data = JSONObject().apply {
                put("status", res.code)
                put("statusText", res.message)
                put("headers", resHeaders)
                put("bodyText", res.body?.string() ?: "")
            }
            deliverOk(reqId, data)
        }
    }

    private fun handleHttpFetchBytes(reqId: String, payload: JSONObject) {
        val urlStr = payload.optString("url", "")
        if (!updateManager.isAllowedUpdateUrl(urlStr)) {
            val host = Uri.parse(urlStr).host?.lowercase() ?: ""
            deliverError(reqId, "拦截非白名单二进制下载请求：$host")
            return
        }
        val req = Request.Builder()
            .url(urlStr)
            .get()
            .header("User-Agent", "better-endfield-gacha-android/0.1.0")
            .build()
        httpClient.newCall(req).execute().use { res ->
            val raw = res.body?.bytes() ?: ByteArray(0)
            val b64 = Base64.encodeToString(raw, Base64.NO_WRAP)
            val data = JSONObject().apply {
                put("status", res.code)
                put("bodyBase64", b64)
            }
            deliverOk(reqId, data)
        }
    }

    private fun handleLoadSnapshot(reqId: String) {
        val file = File(filesDir, SNAPSHOT_FILE)
        if (!file.exists()) {
            deliverOk(reqId, null)
            return
        }
        val text = file.readText(Charsets.UTF_8)
        if (text.isBlank()) {
            deliverOk(reqId, null)
            return
        }
        deliverOk(reqId, JSONObject(text))
    }

    private fun handleSaveSnapshot(reqId: String, payload: JSONObject) {
        val snap = payload.opt("snapshot")
        if (snap == null || snap == JSONObject.NULL) {
            deliverOk(reqId, null)
            return
        }
        val tmp = File(filesDir, "$SNAPSHOT_FILE.tmp")
        val dest = File(filesDir, SNAPSHOT_FILE)
        tmp.writeText(snap.toString(), Charsets.UTF_8)
        if (!tmp.renameTo(dest)) {
            tmp.copyTo(dest, overwrite = true)
            tmp.delete()
        }
        deliverOk(reqId, null)
    }

    private fun handleShareExportFile(reqId: String, payload: JSONObject) {
        val rawName = payload.optString("filename", "beg-export.json")
        val safeName = File(rawName).name.replace(Regex("[^A-Za-z0-9._-]"), "_")
        val mime = payload.optString("mime", "application/json").substringBefore(";").ifBlank { "text/plain" }
        val text = payload.optString("text", "")

        val exportDir = File(cacheDir, "exports").apply { mkdirs() }
        val file = File(exportDir, safeName)
        file.writeText(text, Charsets.UTF_8)

        val uri = FileProvider.getUriForFile(this, "${packageName}.fileprovider", file)
        runOnUiThread {
            try {
                val shareIntent = Intent(Intent.ACTION_SEND).apply {
                    type = mime
                    putExtra(Intent.EXTRA_STREAM, uri)
                    addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
                }
                startActivity(Intent.createChooser(shareIntent, "导出抽卡记录"))
                deliverOk(reqId, true)
            } catch (e: Exception) {
                deliverError(reqId, e.message ?: "无法调起系统分享")
            }
        }
    }

    override fun onDestroy() {
        executor.shutdownNow()
        webView.destroy()
        super.onDestroy()
    }

    companion object {
        private const val APP_ORIGIN_PREFIX = "https://appassets.androidplatform.net/www/"
        private const val SNAPSHOT_FILE = "mobile-snapshot.json"
        private val ALLOWED_API_HOSTS = setOf(
            "as.hypergryph.com",
            "as.gryphline.com",
            "binding-api-account-prod.hypergryph.com",
            "binding-api-account-prod.gryphline.com",
            "u8.hypergryph.com",
            "u8.gryphline.com",
            "ef-webview.hypergryph.com",
            "ef-webview.gryphline.com",
            "web-api.hypergryph.com",
            "web-api.gryphline.com",
        )
    }
}
