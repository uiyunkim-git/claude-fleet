package com.claudefleet.app;

import android.annotation.SuppressLint;
import android.app.Activity;
import android.app.AlertDialog;
import android.content.ActivityNotFoundException;
import android.content.Intent;
import android.content.SharedPreferences;
import android.graphics.Color;
import android.net.Uri;
import android.os.Bundle;
import android.text.InputType;
import android.view.View;
import android.webkit.CookieManager;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.EditText;
import android.widget.FrameLayout;

/**
 * Claude Fleet for Android: a full-screen WebView for the control plane.
 * Same-origin pages stay in the app; everything else (claude.ai, GitHub, APK
 * downloads) opens in the system browser. Cookies persist so the sign-in sticks.
 */
public class MainActivity extends Activity {
    private static final String PREFS = "fleet";
    private static final String KEY_URL = "url";

    private WebView web;
    private SharedPreferences prefs;
    private boolean errorShown = false;

    private String baseUrl() {
        return prefs.getString(KEY_URL, BuildConfig.FLEET_URL);
    }

    private String baseHost() {
        Uri u = Uri.parse(baseUrl());
        return u.getHost() == null ? "" : u.getHost();
    }

    @SuppressLint("SetJavaScriptEnabled")
    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        prefs = getSharedPreferences(PREFS, MODE_PRIVATE);

        FrameLayout root = new FrameLayout(this);
        root.setBackgroundColor(Color.parseColor("#0B0D10"));
        web = new WebView(this);
        web.setBackgroundColor(Color.parseColor("#0B0D10"));
        root.addView(web, new FrameLayout.LayoutParams(FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.MATCH_PARENT));
        setContentView(root);

        WebSettings s = web.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);
        s.setDatabaseEnabled(true);
        s.setTextZoom(100);
        s.setMediaPlaybackRequiresUserGesture(false);
        s.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);
        s.setUserAgentString(s.getUserAgentString() + " ClaudeFleetApp/" + BuildConfig.VERSION_NAME);

        CookieManager cookies = CookieManager.getInstance();
        cookies.setAcceptCookie(true);
        cookies.setAcceptThirdPartyCookies(web, false);

        web.setWebChromeClient(new WebChromeClient());
        web.setWebViewClient(new WebViewClient() {
            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                Uri uri = request.getUrl();
                if (baseHost().equalsIgnoreCase(uri.getHost()) && !uri.getPath().startsWith("/download/")) return false;
                openExternal(uri);
                return true;
            }

            @Override
            public void onReceivedError(WebView view, WebResourceRequest request, WebResourceError error) {
                if (request.isForMainFrame()) showConnectionError(String.valueOf(error.getDescription()));
            }

            @Override
            public void onPageFinished(WebView view, String url) {
                errorShown = false;
                CookieManager.getInstance().flush();
            }
        });
        web.setDownloadListener((url, userAgent, contentDisposition, mimeType, contentLength) -> openExternal(Uri.parse(url)));

        if (savedInstanceState != null) web.restoreState(savedInstanceState);
        else web.loadUrl(baseUrl());
    }

    private void openExternal(Uri uri) {
        try {
            startActivity(new Intent(Intent.ACTION_VIEW, uri));
        } catch (ActivityNotFoundException ignored) {
        }
    }

    private void showConnectionError(String detail) {
        if (errorShown || isFinishing()) return;
        errorShown = true;
        new AlertDialog.Builder(this)
                .setTitle("Can't reach Claude Fleet")
                .setMessage(baseUrl() + "\n\n" + detail + "\n\nThe server is only reachable from your Tailscale network. Make sure Tailscale is connected on this phone.")
                .setPositiveButton("Retry", (d, w) -> { errorShown = false; web.loadUrl(baseUrl()); })
                .setNeutralButton("Change address", (d, w) -> { errorShown = false; askForUrl(); })
                .setCancelable(false)
                .show();
    }

    private void askForUrl() {
        EditText input = new EditText(this);
        input.setInputType(InputType.TYPE_TEXT_VARIATION_URI);
        input.setText(baseUrl());
        input.setSelectAllOnFocus(true);
        FrameLayout box = new FrameLayout(this);
        int pad = (int) (20 * getResources().getDisplayMetrics().density);
        box.setPadding(pad, pad / 2, pad, 0);
        box.addView(input);
        new AlertDialog.Builder(this)
                .setTitle("Control plane address")
                .setView(box)
                .setPositiveButton("Save", (d, w) -> {
                    String v = input.getText().toString().trim().replaceAll("/+$", "");
                    if (!v.startsWith("http")) v = "https://" + v;
                    prefs.edit().putString(KEY_URL, v).apply();
                    web.loadUrl(v);
                })
                .setNegativeButton("Reset", (d, w) -> {
                    prefs.edit().remove(KEY_URL).apply();
                    web.loadUrl(baseUrl());
                })
                .show();
    }

    @Override
    public void onBackPressed() {
        if (web.canGoBack()) web.goBack();
        else super.onBackPressed();
    }

    @Override
    protected void onPause() {
        super.onPause();
        CookieManager.getInstance().flush();
    }

    @Override
    protected void onSaveInstanceState(Bundle outState) {
        super.onSaveInstanceState(outState);
        web.saveState(outState);
    }
}
