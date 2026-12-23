package com.neoaurora.neochat

import android.content.ContentValues
import android.content.Context
import android.net.Uri
import android.os.Build
import android.os.Environment
import android.provider.MediaStore
import android.util.Base64
import android.webkit.MimeTypeMap
import android.webkit.URLUtil
import android.widget.Toast
import okhttp3.Request
import java.io.File
import java.io.IOException
import java.io.OutputStream
import java.util.concurrent.Executors

/** Saves files into the phone's Downloads folder. */
class Files(private val c: Context) {
    /** One at a time, so the pieces of a file stay in order. */
    private val pieces = Executors.newSingleThreadExecutor()
    private val network = Executors.newFixedThreadPool(2)
    private val open = HashMap<String, Target>()

    private class Target(val name: String, val out: OutputStream, val done: () -> Unit, val undo: () -> Unit)

    /** A file the page made itself, sent in pieces (bridge.js). */
    fun start(id: String, name: String, type: String) = pieces.execute {
        runCatching { create(name, type) }.onSuccess { open[id] = it }.onFailure { toast(R.string.save_failed) }
    }

    fun chunk(id: String, data: String) = pieces.execute {
        val t = open[id] ?: return@execute
        runCatching { t.out.write(Base64.decode(data, Base64.DEFAULT)) }.onFailure { drop(id) }
    }

    fun end(id: String) = pieces.execute {
        val t = open.remove(id) ?: return@execute
        finish(t)
    }

    fun fail(id: String) = pieces.execute { drop(id) }

    private fun drop(id: String) {
        open.remove(id)?.let { abandon(it) }
        toast(R.string.save_failed)
    }

    private fun abandon(t: Target) {
        runCatching { t.out.close() }
        runCatching { t.undo() }
    }

    private fun finish(t: Target) {
        runCatching {
            t.out.close()
            t.done()
        }.onSuccess { toast(R.string.saved, t.name) }.onFailure {
            abandon(t)
            toast(R.string.save_failed)
        }
    }

    /** A file on the server. Our own client is used because the system's knows no accepted certificates. */
    fun download(url: String, disposition: String?, type: String?) {
        toast(R.string.saving)
        val name = nameFrom(url, disposition, type)
        network.execute {
            var target: Target? = null
            try {
                Net.client(Prefs.pin).newCall(Request.Builder().url(url).build()).execute().use { res ->
                    if (!res.isSuccessful) throw IOException("HTTP ${res.code}")
                    target = create(name, type ?: res.header("Content-Type").orEmpty())
                    res.body!!.byteStream().copyTo(target.out, 256 * 1024)
                }
                finish(target!!)
            } catch (e: Exception) {
                target?.let { abandon(it) }
                toast(R.string.save_failed)
            }
        }
    }

    private fun create(rawName: String, rawType: String): Target {
        val type = rawType.substringBefore(';').trim().ifEmpty { "application/octet-stream" }
        val name = cleanName(rawName, type)
        if (Build.VERSION.SDK_INT >= 29) {
            val cr = c.contentResolver
            val v = ContentValues().apply {
                put(MediaStore.Downloads.DISPLAY_NAME, name)
                put(MediaStore.Downloads.MIME_TYPE, type)
                put(MediaStore.Downloads.IS_PENDING, 1)
            }
            val uri: Uri = cr.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, v) ?: throw IOException("no Downloads")
            val undo: () -> Unit = { cr.delete(uri, null, null) }
            val out = try {
                cr.openOutputStream(uri) ?: throw IOException("cannot write")
            } catch (e: Exception) {
                undo()
                throw e
            }
            return Target(name, out, { cr.update(uri, ContentValues().apply { put(MediaStore.Downloads.IS_PENDING, 0) }, null, null) }, undo)
        }
        @Suppress("DEPRECATION")
        val dir = Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_DOWNLOADS).apply { mkdirs() }
        var f = File(dir, name)
        var n = 1
        while (!f.createNewFile()) f = File(dir, "${name.substringBeforeLast('.')} (${n++})" + name.substringAfterLast('.', "").let { if (it.isEmpty()) "" else ".$it" })
        return Target(f.name, f.outputStream(), {}, { f.delete() })
    }

    private fun toast(id: Int, vararg args: Any) = App.main.post { Toast.makeText(c, c.getString(id, *args), Toast.LENGTH_SHORT).show() }

    companion object {
        /** A plain file name: no folders, nothing hidden, nothing a file system refuses. */
        fun cleanName(raw: String, type: String): String {
            val s = raw.substringAfterLast('/').substringAfterLast('\\')
                .map { if (it.isISOControl() || it in "<>:\"|?*") '_' else it }.joinToString("")
                .trim().trimStart('.')
            val dot = s.lastIndexOf('.')
            val ext = if (dot > 0) s.substring(dot).take(20) else ""
            val stem = (if (dot > 0) s.substring(0, dot) else s).take(120)
            if (stem.isNotEmpty()) return stem + ext
            return "neochat." + (MimeTypeMap.getSingleton().getExtensionFromMimeType(type) ?: "bin")
        }

        fun nameFrom(url: String, disposition: String?, type: String?): String {
            // The server sends the real name as filename*=UTF-8''…, which guessFileName ignores.
            val star = disposition?.let { Regex("filename\\*=(?:UTF-8|utf-8)''([^;]+)").find(it) }?.groupValues?.get(1)
            return star?.let { Uri.decode(it.trim()) } ?: URLUtil.guessFileName(url, disposition, type)
        }
    }
}
