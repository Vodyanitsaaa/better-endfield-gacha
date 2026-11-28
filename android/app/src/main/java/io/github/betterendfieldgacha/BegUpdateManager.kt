package io.github.betterendfieldgacha

import android.app.Activity
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.provider.Settings
import android.util.Base64
import android.webkit.WebResourceResponse
import androidx.core.content.FileProvider
import okhttp3.OkHttpClient
import okhttp3.Request
import org.json.JSONArray
import org.json.JSONObject
import java.io.ByteArrayInputStream
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.FileInputStream
import java.security.MessageDigest
import java.util.zip.ZipFile
import java.util.zip.ZipInputStream

/**
 * 移动端更新检查、多镜像 APK 下载校验与图鉴/UP 规则热补丁管理器。
 * 所有持久化状态仅保存在应用私有目录（filesDir/media-override 与 cacheDir/updates）。
 */
class BegUpdateManager(private val context: Context) {
    private val mediaOverrideDir = File(context.filesDir, "media-override")
    private val settingsFile = File(context.filesDir, "update-settings.json")
    private val updatesCacheDir = File(context.cacheDir, "updates")
    private val stagedMetaFile = File(updatesCacheDir, "staged.json")

    fun interceptMediaRequest(uri: Uri): WebResourceResponse? {
        if (uri.scheme != "https" || uri.host != "appassets.androidplatform.net") return null
        val path = uri.path ?: return null
        if (!path.startsWith("/www/media/")) return null
        val rel = path.removePrefix("/www/media/")

        if (rel == "manifest.json") {
            val overrideManifestFile = File(mediaOverrideDir, "manifest.json")
            if (!overrideManifestFile.isFile) return null
            return try {
                val builtinText = context.assets.open("www/media/manifest.json").bufferedReader(Charsets.UTF_8).use {
                    it.readText()
                }
                val overrideText = overrideManifestFile.readText(Charsets.UTF_8)
                val merged = mergeManifestJson(JSONObject(builtinText), JSONObject(overrideText))
                val bytes = merged.toString().toByteArray(Charsets.UTF_8)
                WebResourceResponse(
                    "application/json",
                    "UTF-8",
                    200,
                    "OK",
                    mapOf("Cache-Control" to "no-store"),
                    ByteArrayInputStream(bytes),
                )
            } catch (_: Exception) {
                null
            }
        }

        if (!SAFE_MEDIA_REL_REGEX.matches(rel)) return null
        val target = resolveSafeMediaFile(rel) ?: return null
        if (!target.isFile) return null
        return try {
            WebResourceResponse("image/webp", null, FileInputStream(target))
        } catch (_: Exception) {
            null
        }
    }

    fun isAllowedUpdateUrl(urlStr: String): Boolean {
        val parsed = try {
            Uri.parse(urlStr)
        } catch (_: Exception) {
            return false
        }
        if (parsed.scheme?.lowercase() != "https" || !parsed.userInfo.isNullOrEmpty()) return false
        val host = parsed.host?.lowercase() ?: return false
        if (host in ALLOWED_UPDATE_HOSTS) return true

        val customPrefix = readValidatedCustomMirror() ?: return false
        if (!urlStr.startsWith(customPrefix)) return false
        val remainder = urlStr.removePrefix(customPrefix)
        return remainder.startsWith("https://github.com/") || remainder.startsWith("https://raw.githubusercontent.com/")
    }

    fun readState(): JSONObject {
        val out = JSONObject()
        val builtinManifest = try {
            context.assets.open("www/media/manifest.json").bufferedReader(Charsets.UTF_8).use { it.readText() }
        } catch (_: Exception) {
            "{}"
        }
        out.put("builtinManifestJson", builtinManifest)

        if (settingsFile.isFile) {
            out.put("settingsJson", settingsFile.readText(Charsets.UTF_8))
        }
        val overrideManifestFile = File(mediaOverrideDir, "manifest.json")
        if (overrideManifestFile.isFile) {
            out.put("overrideManifestJson", overrideManifestFile.readText(Charsets.UTF_8))
        }
        val remoteUpFile = File(mediaOverrideDir, "up-map.json")
        if (remoteUpFile.isFile) {
            out.put("remoteUpMapJson", remoteUpFile.readText(Charsets.UTF_8))
        }

        val paths = JSONArray()
        if (mediaOverrideDir.isDirectory) {
            val basePrefix = mediaOverrideDir.canonicalPath + File.separator
            mediaOverrideDir.walkTopDown().forEach { f ->
                if (f.isFile && f.canonicalPath.startsWith(basePrefix)) {
                    val rel = f.canonicalPath.removePrefix(basePrefix).replace(File.separatorChar, '/')
                    if (SAFE_MEDIA_REL_REGEX.matches(rel)) {
                        paths.put(rel)
                    }
                }
            }
        }
        out.put("localOverridePaths", paths)

        val staged = readValidStagedMeta()
        out.put("staged", staged ?: JSONObject.NULL)
        return out
    }

    fun writeSettings(settingsJson: String) {
        val obj = JSONObject(settingsJson)
        val rawCustom = obj.optString("customMirror", "")
        if (rawCustom.isNotBlank() && sanitizeCustomMirrorUrl(rawCustom) == null) {
            throw IllegalArgumentException("自定义镜像地址仅允许公网 https:// 域名")
        }
        atomicWriteText(settingsFile, obj.toString(2) + "\n")
    }

    fun writeMediaOverrides(files: JSONArray, deltaManifestJson: String) {
        for (i in 0 until files.length()) {
            val item = files.optJSONObject(i) ?: continue
            val relPath = item.optString("relPath", "")
            val b64 = item.optString("base64", "")
            val dest = resolveSafeMediaFile(relPath)
                ?: throw IllegalArgumentException("非法的媒体相对路径：$relPath")
            val bytes = Base64.decode(b64, Base64.DEFAULT)
            if (!isValidWebp(bytes)) {
                throw IllegalArgumentException("无效的 WebP 图像数据：$relPath")
            }
            atomicWriteBytes(dest, bytes)
        }
        val manifestObj = JSONObject(deltaManifestJson)
        atomicWriteText(File(mediaOverrideDir, "manifest.json"), manifestObj.toString(2) + "\n")
    }

    fun writeRemoteUpMap(remoteUpMapJson: String) {
        val obj = JSONObject(remoteUpMapJson)
        atomicWriteText(File(mediaOverrideDir, "up-map.json"), obj.toString(2) + "\n")
    }

    fun importMediaZip(zipBase64: String): JSONObject {
        val zipBytes = Base64.decode(zipBase64, Base64.DEFAULT)
        if (zipBytes.isEmpty() || zipBytes.size > MAX_ZIP_PACK_BYTES) {
            throw IllegalArgumentException("离线压缩包大小无效或超过 64 MB 上限")
        }

        val addedAssets = JSONArray()
        val failed = JSONArray()
        var explicitManifestJson: String? = null
        var upMapJson: String? = null
        var entryCount = 0
        var totalUncompressed = 0L

        ZipInputStream(ByteArrayInputStream(zipBytes)).use { zis ->
            while (true) {
                val entry = zis.nextEntry ?: break
                entryCount += 1
                if (entryCount > MAX_ZIP_ENTRIES) {
                    throw IllegalArgumentException("ZIP 条目数超出限制")
                }
                if (entry.isDirectory) {
                    zis.closeEntry()
                    continue
                }
                val clean = sanitizeZipEntryPath(entry.name)
                if (clean == null) {
                    zis.closeEntry()
                    continue
                }

                val data = readEntryBytesLimited(zis, MAX_ZIP_PACK_BYTES - totalUncompressed)
                totalUncompressed += data.size
                zis.closeEntry()

                when {
                    clean == "manifest.json" || clean.endsWith("/media/manifest.json") -> {
                        explicitManifestJson = data.toString(Charsets.UTF_8).trimStart('\uFEFF')
                    }
                    clean == "up-map.json" || clean == "up-map.override.json" || clean.endsWith("/up-map.json") -> {
                        upMapJson = data.toString(Charsets.UTF_8).trimStart('\uFEFF')
                    }
                    else -> {
                        val rel = extractMediaRelFromZipName(clean) ?: continue
                        if (!isValidWebp(data)) {
                            failed.put(JSONObject().apply {
                                put("path", rel)
                                put("reason", "无效的 WebP 图像文件头")
                            })
                            continue
                        }
                        val dest = resolveSafeMediaFile(rel) ?: continue
                        atomicWriteBytes(dest, data)
                        addedAssets.put(rel)
                    }
                }
            }
        }

        return JSONObject().apply {
            put("addedAssets", addedAssets)
            if (explicitManifestJson != null) put("explicitManifestJson", explicitManifestJson)
            if (upMapJson != null) put("upMapJson", upMapJson)
            put("failed", failed)
        }
    }

    fun downloadAndStageApk(client: OkHttpClient, userAgent: String, payload: JSONObject): JSONObject {
        val version = payload.optString("version", "").trim()
        val tagName = payload.optString("tagName", "").trim()
        val rawAssetName = payload.optString("assetName", "").trim()
        val safeAssetName = File(rawAssetName).name
        if (version.isEmpty() || !SAFE_APK_NAME_REGEX.matches(safeAssetName)) {
            throw IllegalArgumentException("非法的 APK 版本或文件名参数")
        }

        val shaCandidates = payload.optJSONArray("sha256CandidateUrls") ?: JSONArray()
        val apkCandidates = payload.optJSONArray("candidateUrls") ?: JSONArray()

        val expectedSha256 = fetchExpectedSha256(client, userAgent, shaCandidates, safeAssetName)
        updatesCacheDir.mkdirs()
        val destFile = File(updatesCacheDir, safeAssetName)
        val tmpFile = File(updatesCacheDir, "$safeAssetName.tmp")
        val errors = mutableListOf<String>()
        var matchedMirrorLabel = ""
        var actualSize = 0L

        for (i in 0 until apkCandidates.length()) {
            val item = apkCandidates.optJSONObject(i) ?: continue
            val label = item.optString("label", "镜像")
            val url = item.optString("url", "")
            if (!isAllowedUpdateUrl(url)) {
                errors.add("$label: 地址未通过安全校验")
                continue
            }
            try {
                tmpFile.delete()
                val req = Request.Builder().url(url).get().header("User-Agent", userAgent).build()
                val actualHex = client.newCall(req).execute().use { res ->
                    if (!res.isSuccessful) {
                        throw IllegalStateException("HTTP ${res.code}")
                    }
                    val body = res.body ?: throw IllegalStateException("空响应体")
                    val digest = MessageDigest.getInstance("SHA-256")
                    var copied = 0L
                    tmpFile.outputStream().use { out ->
                        body.byteStream().use { input ->
                            val buf = ByteArray(16 * 1024)
                            while (true) {
                                val n = input.read(buf)
                                if (n <= 0) break
                                copied += n
                                if (copied > MAX_APK_BYTES) {
                                    throw IllegalStateException("安装包体积超过 250 MB 上限")
                                }
                                digest.update(buf, 0, n)
                                out.write(buf, 0, n)
                            }
                        }
                    }
                    actualSize = copied
                    digest.digest().joinToString("") { "%02x".format(it) }
                }

                if (!actualHex.equals(expectedSha256, ignoreCase = true)) {
                    throw IllegalStateException("SHA256 校验不匹配")
                }
                if (!isValidApkFile(tmpFile)) {
                    throw IllegalStateException("安装包结构无效（可能下载到了错误页面）")
                }

                if (!tmpFile.renameTo(destFile)) {
                    tmpFile.copyTo(destFile, overwrite = true)
                    tmpFile.delete()
                }
                matchedMirrorLabel = label
                break
            } catch (e: Exception) {
                tmpFile.delete()
                errors.add("$label: ${e.message ?: "下载失败"}")
            }
        }

        if (matchedMirrorLabel.isEmpty()) {
            throw IllegalStateException("所有下载源均失败：${errors.joinToString("；")}")
        }

        val info = JSONObject().apply {
            put("version", version)
            put("tagName", tagName)
            put("assetName", safeAssetName)
            put("filePath", destFile.absolutePath)
            put("sha256", expectedSha256)
            put("size", actualSize)
            put("mode", "android-apk")
            put("mirrorUsed", matchedMirrorLabel)
            put("stagedAt", System.currentTimeMillis())
        }
        atomicWriteText(stagedMetaFile, info.toString(2) + "\n")
        return info
    }

    fun installStagedApk(activity: Activity, requestedVersion: String): JSONObject {
        val staged = readValidStagedMeta()
            ?: throw IllegalStateException("未找到已校验完成的 APK 安装包，请重新下载")
        val stagedVer = staged.optString("version", "")
        if (requestedVersion.isNotBlank() && stagedVer != requestedVersion) {
            throw IllegalStateException("已缓存 APK 版本（v$stagedVer）与请求不一致")
        }
        val apkFile = File(staged.optString("filePath", ""))
        if (!apkFile.isFile) {
            throw IllegalStateException("APK 安装包缓存已丢失，请重新下载")
        }

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && !activity.packageManager.canRequestPackageInstalls()) {
            val permIntent = Intent(
                Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                Uri.parse("package:${activity.packageName}"),
            ).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            activity.startActivity(permIntent)
            return JSONObject().apply {
                put("started", false)
                put("message", "请在系统设置中允许「安装未知应用」，授权后返回再次点击「立即安装 APK」")
            }
        }

        val contentUri = FileProvider.getUriForFile(activity, "${activity.packageName}.fileprovider", apkFile)
        val installIntent = Intent(Intent.ACTION_VIEW).apply {
            setDataAndType(contentUri, "application/vnd.android.package-archive")
            addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_ACTIVITY_NEW_TASK)
        }
        activity.startActivity(installIntent)
        return JSONObject().apply {
            put("started", true)
            put("message", "已调起系统应用安装器（若之前使用不同密钥签名，系统提示冲突时请先卸载旧版）")
        }
    }

    fun openReleasePage(activity: Activity, url: String): Boolean {
        val parsed = Uri.parse(url)
        if (parsed.scheme?.lowercase() != "https" ||
            parsed.host?.lowercase() != "github.com" ||
            !(parsed.path ?: "").contains("/releases")
        ) {
            return false
        }
        return try {
            val intent = Intent(Intent.ACTION_VIEW, parsed).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            activity.startActivity(intent)
            true
        } catch (_: Exception) {
            false
        }
    }

    private fun fetchExpectedSha256(
        client: OkHttpClient,
        userAgent: String,
        candidates: JSONArray,
        expectedAssetName: String,
    ): String {
        val errs = mutableListOf<String>()
        for (i in 0 until candidates.length()) {
            val item = candidates.optJSONObject(i) ?: continue
            val label = item.optString("label", "镜像")
            val url = item.optString("url", "")
            if (!isAllowedUpdateUrl(url)) {
                errs.add("$label: 地址未通过安全校验")
                continue
            }
            try {
                val req = Request.Builder().url(url).get().header("User-Agent", userAgent).build()
                client.newCall(req).execute().use { res ->
                    if (!res.isSuccessful) throw IllegalStateException("HTTP ${res.code}")
                    val text = res.body?.string() ?: ""
                    val hex = parseSha256Text(text, expectedAssetName)
                        ?: throw IllegalStateException("未包含有效的 SHA256 摘要")
                    return hex
                }
            } catch (e: Exception) {
                errs.add("$label: ${e.message ?: "读取校验文件失败"}")
            }
        }
        throw IllegalStateException("无法获取安装包 SHA256 校验文件：${errs.joinToString("；")}")
    }

    private fun readValidStagedMeta(): JSONObject? {
        if (!stagedMetaFile.isFile) return null
        return try {
            val obj = JSONObject(stagedMetaFile.readText(Charsets.UTF_8))
            val filePath = obj.optString("filePath", "")
            val f = File(filePath)
            val cachePrefix = updatesCacheDir.canonicalPath + File.separator
            if (filePath.isNotBlank() && f.isFile && f.canonicalPath.startsWith(cachePrefix)) obj else null
        } catch (_: Exception) {
            null
        }
    }

    private fun readValidatedCustomMirror(): String? {
        if (!settingsFile.isFile) return null
        return try {
            val raw = JSONObject(settingsFile.readText(Charsets.UTF_8)).optString("customMirror", "")
            sanitizeCustomMirrorUrl(raw)
        } catch (_: Exception) {
            null
        }
    }

    private fun resolveSafeMediaFile(relPath: String): File? {
        val m = SAFE_MEDIA_REL_REGEX.matchEntire(relPath) ?: return null
        val dest = File(File(mediaOverrideDir, m.groupValues[1]), m.groupValues[2])
        val base = mediaOverrideDir.canonicalPath + File.separator
        return if (dest.canonicalPath.startsWith(base)) dest else null
    }

    private fun atomicWriteText(dest: File, text: String) {
        atomicWriteBytes(dest, text.toByteArray(Charsets.UTF_8))
    }

    private fun atomicWriteBytes(dest: File, bytes: ByteArray) {
        dest.parentFile?.mkdirs()
        val tmp = File(dest.parentFile, "${dest.name}.tmp")
        tmp.writeBytes(bytes)
        if (!tmp.renameTo(dest)) {
            tmp.copyTo(dest, overwrite = true)
            tmp.delete()
        }
    }

    companion object {
        private const val MAX_APK_BYTES = 250L * 1024L * 1024L
        private const val MAX_ZIP_PACK_BYTES = 64 * 1024 * 1024L
        private const val MAX_ZIP_ENTRIES = 2000
        private const val MAX_SINGLE_WEBP_BYTES = 4 * 1024 * 1024

        private val SAFE_MEDIA_REL_REGEX = Regex("^(chars|weapons|boxes|currency|avatars|banners)/([A-Za-z0-9_.-]+\\.webp)$")
        private val SAFE_APK_NAME_REGEX = Regex("^[A-Za-z0-9._-]+\\.apk$")
        private val SHA256_LINE_REGEX = Regex("^([0-9a-fA-F]{64})(?:\\s+\\*?(.+))?$")
        private val ALLOWED_UPDATE_HOSTS = setOf(
            "github.com",
            "raw.githubusercontent.com",
            "cdn.jsdelivr.net",
            "ghfast.top",
            "gh-proxy.com",
            "gh-proxy.org",
        )

        private fun isValidWebp(bytes: ByteArray): Boolean {
            if (bytes.size < 12 || bytes.size > MAX_SINGLE_WEBP_BYTES) return false
            return bytes[0] == 0x52.toByte() &&
                bytes[1] == 0x49.toByte() &&
                bytes[2] == 0x46.toByte() &&
                bytes[3] == 0x46.toByte() &&
                bytes[8] == 0x57.toByte() &&
                bytes[9] == 0x45.toByte() &&
                bytes[10] == 0x42.toByte() &&
                bytes[11] == 0x50.toByte()
        }

        private fun isValidApkFile(file: File): Boolean {
            return try {
                ZipFile(file).use { zf -> zf.getEntry("AndroidManifest.xml") != null }
            } catch (_: Exception) {
                false
            }
        }

        private fun parseSha256Text(text: String, expectedFileName: String): String? {
            for (rawLine in text.trimStart('\uFEFF').split('\r', '\n')) {
                val line = rawLine.trim()
                if (line.isEmpty()) continue
                val m = SHA256_LINE_REGEX.matchEntire(line) ?: continue
                val hex = m.groupValues[1].lowercase()
                val filePart = m.groupValues[2].trim()
                if (filePart.isNotEmpty()) {
                    val base = filePart.split('/', '\\').lastOrNull()
                    if (!base.isNullOrEmpty() && base != expectedFileName) continue
                }
                return hex
            }
            return null
        }

        private fun sanitizeZipEntryPath(rawName: String): String? {
            if (rawName.isEmpty() || rawName.contains('\u0000')) return null
            val normalized = rawName.replace('\\', '/')
            if (normalized.startsWith("/") || Regex("^[A-Za-z]:").containsMatchIn(normalized)) return null
            val parts = normalized.split('/').filter { it.isNotEmpty() }
            if (parts.isEmpty() || parts.any { it == "." || it == ".." }) return null
            return parts.joinToString("/")
        }

        private fun extractMediaRelFromZipName(clean: String): String? {
            for (prefix in listOf("src/web/public/media/", "dist-web/media/", "dist-mobile/media/", "media/")) {
                if (clean.startsWith(prefix)) {
                    val rest = clean.removePrefix(prefix)
                    if (SAFE_MEDIA_REL_REGEX.matches(rest)) return rest
                }
            }
            return if (SAFE_MEDIA_REL_REGEX.matches(clean)) clean else null
        }

        private fun readEntryBytesLimited(zis: ZipInputStream, maxBytes: Long): ByteArray {
            val out = ByteArrayOutputStream()
            val buf = ByteArray(8192)
            var readTotal = 0L
            while (true) {
                val n = zis.read(buf)
                if (n <= 0) break
                readTotal += n
                if (readTotal > maxBytes) {
                    throw IllegalArgumentException("离线压缩包解压总大小超过 64 MB 上限")
                }
                out.write(buf, 0, n)
            }
            return out.toByteArray()
        }

        private fun sanitizeCustomMirrorUrl(raw: String): String? {
            val trimmed = raw.trim()
            if (trimmed.isEmpty() || trimmed.any { it.isWhitespace() }) return null
            val parsed = Uri.parse(trimmed)
            if (parsed.scheme?.lowercase() != "https" || !parsed.userInfo.isNullOrEmpty()) return null
            val host = parsed.host?.lowercase()?.trim('[', ']') ?: return null
            if (host.isEmpty() ||
                host == "localhost" ||
                host.endsWith(".localhost") ||
                host.endsWith(".local") ||
                host.endsWith(".internal")
            ) {
                return null
            }
            if (host == "::1" || host.startsWith("fe80:") || host.startsWith("fc") || host.startsWith("fd")) {
                return null
            }
            val ipv4 = Regex("^(\\d{1,3})\\.(\\d{1,3})\\.(\\d{1,3})\\.(\\d{1,3})$").matchEntire(host)
            if (ipv4 != null) {
                val a = ipv4.groupValues[1].toIntOrNull() ?: return null
                val b = ipv4.groupValues[2].toIntOrNull() ?: return null
                if (a == 10 || a == 127 || a == 0) return null
                if (a == 169 && b == 254) return null
                if (a == 172 && b in 16..31) return null
                if (a == 192 && b == 168) return null
                if (a == 100 && b in 64..127) return null
            }
            return if (trimmed.endsWith("/")) trimmed else "$trimmed/"
        }

        private fun mergeManifestJson(base: JSONObject, overlay: JSONObject): JSONObject {
            val merged = JSONObject()
            merged.put("version", maxOf(base.optInt("version", 1), overlay.optInt("version", 1)))
            for (listKey in listOf("chars", "weapons", "boxes", "currency")) {
                val seen = LinkedHashSet<String>()
                for (arr in listOf(base.optJSONArray(listKey), overlay.optJSONArray(listKey))) {
                    if (arr == null) continue
                    for (i in 0 until arr.length()) {
                        val s = arr.optString(i, "")
                        if (s.isNotEmpty()) seen.add(s)
                    }
                }
                merged.put(listKey, JSONArray(seen.toList()))
            }

            val avatarById = LinkedHashMap<String, Any>()
            for (arr in listOf(base.optJSONArray("avatars"), overlay.optJSONArray("avatars"))) {
                if (arr == null) continue
                for (i in 0 until arr.length()) {
                    val item = arr.opt(i) ?: continue
                    val id = if (item is JSONObject) item.optString("id", "") else item.toString()
                    if (id.isNotEmpty()) avatarById[id] = item
                }
            }
            merged.put("avatars", JSONArray(avatarById.values.toList()))

            for (mapKey in listOf("banners", "itemAlias")) {
                val mapOut = JSONObject()
                for (src in listOf(base.optJSONObject(mapKey), overlay.optJSONObject(mapKey))) {
                    if (src == null) continue
                    val keys = src.keys()
                    while (keys.hasNext()) {
                        val k = keys.next()
                        mapOut.put(k, src.opt(k))
                    }
                }
                merged.put(mapKey, mapOut)
            }
            return merged
        }
    }
}
