package org.duckdns.ablazov.kassa

import android.Manifest
import android.net.Uri
import android.webkit.PermissionRequest
import android.webkit.WebResourceRequest
import android.webkit.WebView
import androidx.core.net.toUri
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config

/** Что пускает обёртка: внутри открывается только касса, камеру и мост получает только её страница. */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
class MainActivityTest {
    private val activity = Robolectric.buildActivity(MainActivity::class.java).setup().get()
    private val web: WebView = activity.findViewById(R.id.web)
    private val host = BuildConfig.KASSA_URL.toUri().host

    @Test
    fun `внутри приложения открывается только касса`() {
        assertTrue(opensInside("https://$host/kassa/index.html"))
        assertNull(openedOutside())

        val others = listOf(
            "https://$host/", "https://$host/admin", // другие разделы того же сервера
            "https://$host:8443/kassa/", "https://$host.example.com/kassa/", "https://user@$host/kassa/", "https://example.com/",
        )
        for (url in others) {
            assertFalse(url, opensInside(url))
            assertEquals(url, openedOutside())
        }
    }

    @Test
    fun `наружу уходят только сайты, телефон и почта, и только с самой страницы`() {
        for (url in listOf("tel:+998901234567", "mailto:shop@example.com")) {
            assertFalse(url, opensInside(url))
            assertEquals(url, openedOutside())
        }
        for (url in listOf("intent://x#Intent;scheme=http;end", "file:///sdcard/x", "content://x/y", "market://details?id=x", "http://$host/kassa/")) {
            assertFalse(url, opensInside(url))
            assertNull(url, openedOutside())
        }
        for (url in listOf("https://example.com/", "tel:112")) {
            assertFalse(url, opensInside(url, mainFrame = false))
            assertNull(url, openedOutside())
        }
    }

    @Test
    fun `камеру получает только страница кассы`() {
        shadowOf(activity).grantPermissions(Manifest.permission.CAMERA)
        assertTrue(cameraGranted("https://$host/"))
        assertFalse(cameraGranted("https://$host/", PermissionRequest.RESOURCE_AUDIO_CAPTURE))
        for (origin in listOf("http://$host/", "https://$host:8443/", "https://example.com/")) assertFalse(origin, cameraGranted(origin))

        web.loadUrl("https://$host/other/")
        assertFalse(cameraGranted("https://$host/"))
    }

    @Test
    fun `слишком длинная очередь не затирает прежнюю копию`() {
        val bridge = shadowOf(web).getJavascriptInterface("KassaAndroid")
        val save = bridge.javaClass.getMethod("saveQueue", String::class.java)
        val load = bridge.javaClass.getMethod("loadQueue")
        val queue = """[{"client_uuid":"a"}]"""

        assertEquals("[]", load.invoke(bridge))
        save.invoke(bridge, queue)
        save.invoke(bridge, "x".repeat(5_000_001))
        assertEquals(queue, load.invoke(bridge))
    }

    private fun opensInside(url: String, mainFrame: Boolean = true): Boolean {
        val request = object : WebResourceRequest {
            override fun getUrl(): Uri = url.toUri()
            override fun isForMainFrame() = mainFrame
            override fun isRedirect() = false
            override fun hasGesture() = true
            override fun getMethod() = "GET"
            override fun getRequestHeaders() = emptyMap<String, String>()
        }
        return !shadowOf(web).webViewClient.shouldOverrideUrlLoading(web, request)
    }

    /** Адрес, который обёртка передала другому приложению; null — ничего не открыла. */
    private fun openedOutside(): String? = shadowOf(activity).nextStartedActivity?.dataString

    private fun cameraGranted(origin: String, resource: String = PermissionRequest.RESOURCE_VIDEO_CAPTURE): Boolean {
        var granted: Boolean? = null
        shadowOf(web).webChromeClient.onPermissionRequest(object : PermissionRequest() {
            override fun getOrigin(): Uri = origin.toUri()
            override fun getResources() = arrayOf(resource)
            override fun grant(resources: Array<out String>) { granted = true }
            override fun deny() { granted = false }
        })
        return granted!!
    }
}
