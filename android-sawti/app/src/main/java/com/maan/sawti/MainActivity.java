package com.maan.sawti;

import android.Manifest;
import android.annotation.SuppressLint;
import android.app.Activity;
import android.content.ContentValues;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Environment;
import android.provider.MediaStore;
import android.util.Base64;
import android.webkit.JavascriptInterface;
import android.webkit.PermissionRequest;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Toast;

import androidx.annotation.NonNull;
import androidx.core.content.FileProvider;
import androidx.webkit.WebViewAssetLoader;

import java.io.File;
import java.io.FileOutputStream;
import java.io.OutputStream;

/**
 * غلاف WebView يحمّل تطبيق «صوتي» من ملفات assets المدمجة داخل الـ APK.
 * WebViewAssetLoader يقدّم الملفات عبر أصل https وهمي حتى يعمل الميكروفون
 * والتخزين المحلي. الواجهة المدمجة تحتاج الإنترنت فقط عند تحويل النص.
 */
public class MainActivity extends Activity {

    private static final String START_URL =
            "https://appassets.androidplatform.net/assets/index.html";
    private static final int REQ_MIC = 1;
    private static final int REQ_FILE = 2;

    private WebView webView;
    private PermissionRequest pendingMic;
    private ValueCallback<Uri[]> pendingFile;

    @SuppressLint({"SetJavaScriptEnabled", "AddJavascriptInterface"})
    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);

        webView = new WebView(this);
        setContentView(webView);

        WebSettings settings = webView.getSettings();
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(true);
        settings.setMediaPlaybackRequiresUserGesture(false);

        final WebViewAssetLoader assetLoader = new WebViewAssetLoader.Builder()
                .addPathHandler("/assets/", new WebViewAssetLoader.AssetsPathHandler(this))
                .build();

        webView.setWebViewClient(new WebViewClient() {
            @Override
            public WebResourceResponse shouldInterceptRequest(
                    WebView view, @NonNull WebResourceRequest request) {
                return assetLoader.shouldInterceptRequest(request.getUrl());
            }

            @Override
            public boolean shouldOverrideUrlLoading(
                    WebView view, @NonNull WebResourceRequest request) {
                // الصفحة المدمجة تبقى داخل التطبيق، وأي رابط خارجي يُفتح في المتصفح
                Uri url = request.getUrl();
                if ("appassets.androidplatform.net".equals(url.getHost())) return false;
                try {
                    startActivity(new Intent(Intent.ACTION_VIEW, url));
                } catch (Exception ignored) {
                    // لا يوجد متصفح
                }
                return true;
            }
        });

        webView.setWebChromeClient(new WebChromeClient() {
            @Override
            public void onPermissionRequest(final PermissionRequest request) {
                runOnUiThread(() -> handleMicRequest(request));
            }

            @Override
            public boolean onShowFileChooser(WebView view, ValueCallback<Uri[]> callback,
                                             FileChooserParams params) {
                if (pendingFile != null) pendingFile.onReceiveValue(null);
                pendingFile = callback;
                Intent pick = new Intent(Intent.ACTION_GET_CONTENT);
                pick.addCategory(Intent.CATEGORY_OPENABLE);
                pick.setType("audio/*");
                try {
                    startActivityForResult(pick, REQ_FILE);
                } catch (Exception e) {
                    pendingFile = null;
                    return false;
                }
                return true;
            }
        });

        // جسر لحفظ المقاطع ومشاركتها، لأن التنزيل والمشاركة لا يعملان داخل WebView
        webView.addJavascriptInterface(new Bridge(), "SawtiNative");

        if (savedInstanceState == null) {
            webView.loadUrl(START_URL);
        } else {
            webView.restoreState(savedInstanceState);
        }
    }

    /** يمنح الصفحة الميكروفون فقط، وللصفحة المدمجة فقط، بعد موافقة المستخدم. */
    private void handleMicRequest(PermissionRequest request) {
        boolean wantsMic = false;
        for (String r : request.getResources()) {
            if (PermissionRequest.RESOURCE_AUDIO_CAPTURE.equals(r)) wantsMic = true;
        }
        if (!wantsMic || !"appassets.androidplatform.net".equals(request.getOrigin().getHost())) {
            request.deny();
            return;
        }
        if (checkSelfPermission(Manifest.permission.RECORD_AUDIO)
                == PackageManager.PERMISSION_GRANTED) {
            request.grant(new String[]{PermissionRequest.RESOURCE_AUDIO_CAPTURE});
        } else {
            if (pendingMic != null) pendingMic.deny();
            pendingMic = request;
            requestPermissions(new String[]{Manifest.permission.RECORD_AUDIO}, REQ_MIC);
        }
    }

    @Override
    public void onRequestPermissionsResult(int code, @NonNull String[] perms,
                                           @NonNull int[] results) {
        super.onRequestPermissionsResult(code, perms, results);
        if (code != REQ_MIC || pendingMic == null) return;
        if (results.length > 0 && results[0] == PackageManager.PERMISSION_GRANTED) {
            pendingMic.grant(new String[]{PermissionRequest.RESOURCE_AUDIO_CAPTURE});
        } else {
            pendingMic.deny();
        }
        pendingMic = null;
    }

    @Override
    protected void onActivityResult(int code, int result, Intent data) {
        super.onActivityResult(code, result, data);
        if (code != REQ_FILE || pendingFile == null) return;
        Uri uri = (result == RESULT_OK && data != null) ? data.getData() : null;
        pendingFile.onReceiveValue(uri == null ? null : new Uri[]{uri});
        pendingFile = null;
    }

    private void toast(final String msg) {
        runOnUiThread(() -> Toast.makeText(this, msg, Toast.LENGTH_LONG).show());
    }

    /** اسم ملف آمن: حروف وأرقام لاتينية وشرطات فقط، وينتهي بـ wav. */
    private static String safeName(String name) {
        String n = name == null ? "" : name.replaceAll("[^A-Za-z0-9._-]", "");
        if (n.isEmpty() || n.startsWith(".")) n = "sawti";
        return n.endsWith(".wav") ? n : n + ".wav";
    }

    private File writeClip(String base64, String name) throws Exception {
        File dir = new File(getCacheDir(), "clips");
        if (!dir.exists() && !dir.mkdirs()) throw new Exception("mkdir");
        File[] old = dir.listFiles();
        if (old != null) for (File f : old) f.delete();
        File out = new File(dir, safeName(name));
        try (FileOutputStream os = new FileOutputStream(out)) {
            os.write(Base64.decode(base64, Base64.DEFAULT));
        }
        return out;
    }

    private void shareClip(String base64, String name) throws Exception {
        File f = writeClip(base64, name);
        Uri uri = FileProvider.getUriForFile(this, "com.maan.sawti.files", f);
        Intent send = new Intent(Intent.ACTION_SEND);
        send.setType("audio/wav");
        send.putExtra(Intent.EXTRA_STREAM, uri);
        send.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
        startActivity(Intent.createChooser(send, null));
    }

    private class Bridge {
        @JavascriptInterface
        public void share(String base64, String name) {
            try {
                shareClip(base64, name);
            } catch (Exception e) {
                toast("تعذرت المشاركة");
            }
        }

        @JavascriptInterface
        public void save(String base64, String name) {
            try {
                if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q) {
                    // قبل أندرويد 10 الحفظ في «التنزيلات» يحتاج صلاحية تخزين؛ نعرض المشاركة بدلًا منه
                    shareClip(base64, name);
                    return;
                }
                ContentValues v = new ContentValues();
                v.put(MediaStore.Downloads.DISPLAY_NAME, safeName(name));
                v.put(MediaStore.Downloads.MIME_TYPE, "audio/wav");
                v.put(MediaStore.Downloads.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS);
                Uri uri = getContentResolver().insert(
                        MediaStore.Downloads.EXTERNAL_CONTENT_URI, v);
                if (uri == null) throw new Exception("insert");
                try (OutputStream os = getContentResolver().openOutputStream(uri)) {
                    if (os == null) throw new Exception("open");
                    os.write(Base64.decode(base64, Base64.DEFAULT));
                }
                toast("تم الحفظ في مجلد التنزيلات");
            } catch (Exception e) {
                toast("تعذر حفظ الملف");
            }
        }
    }

    @Override
    protected void onSaveInstanceState(@NonNull Bundle outState) {
        super.onSaveInstanceState(outState);
        webView.saveState(outState);
    }

    @Override
    public void onBackPressed() {
        if (webView.canGoBack()) {
            webView.goBack();
        } else {
            super.onBackPressed();
        }
    }
}
