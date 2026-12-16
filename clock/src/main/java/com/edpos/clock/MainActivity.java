package com.edpos.clock;

import android.Manifest;
import android.app.Activity;
import android.app.AlertDialog;
import android.content.ActivityNotFoundException;
import android.content.ClipData;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.graphics.Color;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.provider.MediaStore;
import android.speech.tts.TextToSpeech;
import android.view.MotionEvent;
import android.view.View;
import android.view.WindowInsets;
import android.view.WindowInsetsController;
import android.view.WindowManager;
import android.webkit.CookieManager;
import android.webkit.JavascriptInterface;
import android.webkit.PermissionRequest;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.EditText;
import android.widget.Toast;

import com.google.zxing.client.android.Intents;
import com.google.zxing.integration.android.IntentIntegrator;
import com.google.zxing.integration.android.IntentResult;

import org.json.JSONObject;

import java.io.File;
import java.util.Locale;

/**
 * แอปลงเวลาเข้างานบนแท็บเล็ต: เปิดหน้าระบบลงเวลา (บน Cloudflare) เต็มจอ
 * แล้วให้หน้าเว็บสั่งสแกนบัตร QR ด้วยกล้องสดผ่าน window.ClkApp
 */
public class MainActivity extends Activity {
    private static final String PREFS = "clock";
    private static final int REQ_FILE = 7;
    private static final int REQ_SHOT = 8;
    private static final int REQ_PERM_SHOT = 9;
    private static final int REQ_PERM_START = 10;
    private static final int REQ_PERM_WEB = 11;

    // หน้าเว็บขอใช้กล้องสด (getUserMedia) ระหว่างรอผู้ใช้อนุญาตสิทธิ์กล้อง
    private PermissionRequest pendingWebReq;

    private WebView web;
    private SharedPreferences prefs;
    private final Handler ui = new Handler(Looper.getMainLooper());

    // เสียงพูดภาษาไทยตอนลงเวลาสำเร็จ
    private TextToSpeech tts;
    private volatile boolean ttsReady;

    // ผลสแกนล่าสุด หน้าเว็บมารับด้วย ClkApp.takeScan()
    private final Object scanLock = new Object();
    private String scanStatus = "none";
    private String scanText = null;

    private ValueCallback<Uri[]> fileCallback;
    private Uri shotUri;
    private File shotFile;
    private WebChromeClient.FileChooserParams pendingParams;

    private int cornerTaps = 0;
    private long cornerFirst = 0;

    @Override
    protected void onCreate(Bundle saved) {
        super.onCreate(saved);
        tts = new TextToSpeech(this, status -> {
            if (status != TextToSpeech.SUCCESS || tts == null) return;
            int r = tts.setLanguage(new Locale("th", "TH"));
            ttsReady = r != TextToSpeech.LANG_MISSING_DATA && r != TextToSpeech.LANG_NOT_SUPPORTED;
        });
        prefs = getSharedPreferences(PREFS, MODE_PRIVATE);
        getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);

        web = new WebView(this);
        web.setBackgroundColor(Color.parseColor("#FCF9E8"));
        setContentView(web);
        hideBars();

        WebSettings s = web.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);
        s.setDatabaseEnabled(true);
        s.setMediaPlaybackRequiresUserGesture(false);
        s.setLoadWithOverviewMode(true);
        s.setUseWideViewPort(true);
        // ไม่ให้ขนาดตัวอักษรของระบบไปขยายหน้าเว็บจนล้นจอ
        s.setTextZoom(100);
        s.setSupportMultipleWindows(false);

        CookieManager cm = CookieManager.getInstance();
        cm.setAcceptCookie(true);
        cm.setAcceptThirdPartyCookies(web, true);

        web.addJavascriptInterface(new Bridge(), "ClkApp");
        web.setWebViewClient(new Client());
        web.setWebChromeClient(new Chrome());

        if (checkSelfPermission(Manifest.permission.CAMERA) != PackageManager.PERMISSION_GRANTED) {
            requestPermissions(new String[]{Manifest.permission.CAMERA}, REQ_PERM_START);
        }

        if (saved != null) web.restoreState(saved);
        else if (url().isEmpty()) askServer(true);
        else web.loadUrl(url());
    }

    private String url() { return prefs.getString("url", ""); }

    @Override
    protected void onSaveInstanceState(Bundle out) {
        super.onSaveInstanceState(out);
        web.saveState(out);
    }

    @Override
    protected void onPause() {
        super.onPause();
        CookieManager.getInstance().flush();
    }

    @Override
    public void onWindowFocusChanged(boolean hasFocus) {
        super.onWindowFocusChanged(hasFocus);
        if (hasFocus) hideBars();
    }

    // เต็มจอ: ซ่อนแถบสถานะและปุ่มนำทาง ปัดขอบจอเพื่อเรียกกลับมาชั่วคราว
    @SuppressWarnings("deprecation")
    private void hideBars() {
        if (Build.VERSION.SDK_INT >= 30) {
            getWindow().setDecorFitsSystemWindows(false);
            WindowInsetsController c = getWindow().getInsetsController();
            if (c != null) {
                c.hide(WindowInsets.Type.statusBars() | WindowInsets.Type.navigationBars());
                c.setSystemBarsBehavior(WindowInsetsController.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE);
            }
        } else {
            getWindow().getDecorView().setSystemUiVisibility(View.SYSTEM_UI_FLAG_IMMERSIVE_STICKY
                | View.SYSTEM_UI_FLAG_FULLSCREEN | View.SYSTEM_UI_FLAG_HIDE_NAVIGATION
                | View.SYSTEM_UI_FLAG_LAYOUT_STABLE | View.SYSTEM_UI_FLAG_LAYOUT_HIDE_NAVIGATION
                | View.SYSTEM_UI_FLAG_LAYOUT_FULLSCREEN);
        }
    }

    @Override
    protected void onDestroy() {
        if (tts != null) { tts.stop(); tts.shutdown(); tts = null; }
        super.onDestroy();
    }

    @Override
    public void onBackPressed() {
        if (web.canGoBack()) web.goBack();
    }

    // แตะมุมซ้ายบน 5 ครั้งภายใน 3 วินาที → เมนูตั้งค่า
    @Override
    public boolean dispatchTouchEvent(MotionEvent ev) {
        if (ev.getAction() == MotionEvent.ACTION_DOWN) {
            float edge = 80 * getResources().getDisplayMetrics().density;
            if (ev.getX() < edge && ev.getY() < edge) {
                long now = System.currentTimeMillis();
                if (now - cornerFirst > 3000) { cornerFirst = now; cornerTaps = 0; }
                if (++cornerTaps >= 5) { cornerTaps = 0; showMenu(); }
            } else cornerTaps = 0;
        }
        return super.dispatchTouchEvent(ev);
    }

    private void showMenu() {
        String[] items = {"โหลดหน้าใหม่", "เปลี่ยนที่อยู่ระบบลงเวลา"};
        new AlertDialog.Builder(this)
                .setTitle("ตั้งค่า")
                .setItems(items, (d, which) -> {
                    if (which == 0) web.reload();
                    else askServer(false);
                })
                .setNegativeButton("ปิด", null)
                .show();
    }

    // ที่อยู่เว็บระบบลงเวลาบน Cloudflare เช่น https://clock-in.ชื่อร้าน.workers.dev
    private void askServer(boolean first) {
        EditText in = new EditText(this);
        in.setHint("https://clock-in.xxxx.workers.dev");
        in.setSingleLine(true);
        in.setText(url());
        AlertDialog.Builder b = new AlertDialog.Builder(this)
                .setTitle("ที่อยู่ระบบลงเวลา")
                .setMessage("ใส่ที่อยู่เว็บระบบลงเวลาบน Cloudflare")
                .setView(in)
                .setCancelable(!first)
                .setPositiveButton("บันทึก", (d, w) -> {
                    String u = in.getText().toString().trim();
                    if (!u.isEmpty() && !u.contains("://")) u = "https://" + u;
                    Uri p = Uri.parse(u);
                    if ("https".equals(p.getScheme()) && p.getHost() != null && !p.getHost().isEmpty()) {
                        prefs.edit().putString("url", u).apply();
                        web.loadUrl(u);
                    } else {
                        Toast.makeText(this, "ที่อยู่ต้องขึ้นต้นด้วย https://", Toast.LENGTH_LONG).show();
                        if (first || url().isEmpty()) askServer(true);
                    }
                });
        if (!first) b.setNegativeButton("ยกเลิก", null);
        b.show();
    }

    // ---------- สแกน QR ----------

    private void startScan(String prompt) {
        synchronized (scanLock) { scanStatus = "pending"; scanText = null; }
        try {
            IntentIntegrator it = new IntentIntegrator(this);
            it.setDesiredBarcodeFormats(IntentIntegrator.QR_CODE);
            it.setPrompt(prompt == null || prompt.isEmpty() ? "สแกนบัตรลงเวลา" : prompt);
            it.setBeepEnabled(true);
            it.setOrientationLocked(false);
            it.setCameraId(frontCamera());
            it.initiateScan();
        } catch (Exception e) {
            synchronized (scanLock) { scanStatus = "nocamera"; }
        }
    }

    // แท็บเล็ตตั้งหันหน้าหาพนักงาน จึงใช้กล้องหน้าก่อน ถ้าไม่มีใช้กล้องหลัง
    private int frontCamera() {
        try {
            android.hardware.camera2.CameraManager m =
                    (android.hardware.camera2.CameraManager) getSystemService(CAMERA_SERVICE);
            String[] ids = m.getCameraIdList();
            for (int i = 0; i < ids.length; i++) {
                Integer f = m.getCameraCharacteristics(ids[i])
                        .get(android.hardware.camera2.CameraCharacteristics.LENS_FACING);
                if (f != null && f == android.hardware.camera2.CameraCharacteristics.LENS_FACING_FRONT) {
                    return i;
                }
            }
        } catch (Exception ignored) { }
        return -1;
    }

    class Bridge {
        @JavascriptInterface public boolean isApp() { return true; }
        @JavascriptInterface public boolean liveCam() { return true; }
        // พูดข้อความ (ภาษาไทย) คืน false ถ้าเครื่องไม่มีเสียงภาษาไทย ให้หน้าเว็บลองวิธีอื่น
        @JavascriptInterface public boolean speak(String text) {
            if (!ttsReady || tts == null || text == null) return false;
            final String t = text.length() > 200 ? text.substring(0, 200) : text;
            ui.post(() -> { if (tts != null) tts.speak(t, TextToSpeech.QUEUE_FLUSH, null, "clk"); });
            return true;
        }

        @JavascriptInterface public void scanQr(String prompt) {
            ui.post(() -> startScan(prompt));
        }

        /** {status: none|pending|ok|cancel|nocamera, text} — ok/cancel/nocamera อ่านได้ครั้งเดียว */
        @JavascriptInterface public String takeScan() {
            synchronized (scanLock) {
                JSONObject o = new JSONObject();
                try {
                    o.put("status", scanStatus);
                    if (scanText != null) o.put("text", scanText);
                } catch (Exception ignored) { }
                if (!"pending".equals(scanStatus)) { scanStatus = "none"; scanText = null; }
                return o.toString();
            }
        }
    }

    // ---------- ถ่ายรูป / เลือกไฟล์ ----------

    private void openChooser(WebChromeClient.FileChooserParams params) {
        boolean wantsCamera = params != null && params.isCaptureEnabled();
        if (wantsCamera) {
            if (checkSelfPermission(Manifest.permission.CAMERA) != PackageManager.PERMISSION_GRANTED) {
                pendingParams = params;
                requestPermissions(new String[]{Manifest.permission.CAMERA}, REQ_PERM_SHOT);
                return;
            }
            if (takePhoto(params)) return;
        }
        pickFile(params);
    }

    private boolean takePhoto(WebChromeClient.FileChooserParams params) {
        String name = "shot-" + System.currentTimeMillis() + ".jpg";
        File dir = getCacheDir();
        File[] old = dir.listFiles((d, n) -> n.startsWith("shot-"));
        if (old != null) for (File f : old) f.delete();
        shotFile = PhotoProvider.fileFor(this, name);
        shotUri = PhotoProvider.uriFor(name);
        Intent i = new Intent(MediaStore.ACTION_IMAGE_CAPTURE);
        i.putExtra(MediaStore.EXTRA_OUTPUT, shotUri);
        i.putExtra("android.intent.extras.CAMERA_FACING", 1);
        i.putExtra("android.intent.extras.LENS_FACING_FRONT", 1);
        i.putExtra("android.intent.extra.USE_FRONT_CAMERA", true);
        i.addFlags(Intent.FLAG_GRANT_WRITE_URI_PERMISSION | Intent.FLAG_GRANT_READ_URI_PERMISSION);
        i.setClipData(ClipData.newRawUri("", shotUri));
        try {
            startActivityForResult(i, REQ_SHOT);
            return true;
        } catch (ActivityNotFoundException | SecurityException e) {
            return false;
        }
    }

    private void pickFile(WebChromeClient.FileChooserParams params) {
        Intent i = new Intent(Intent.ACTION_GET_CONTENT);
        i.addCategory(Intent.CATEGORY_OPENABLE);
        i.setType("image/*");
        try {
            startActivityForResult(Intent.createChooser(i, "เลือกรูป"), REQ_FILE);
        } catch (ActivityNotFoundException e) {
            finishChooser(null);
        }
    }

    private void finishChooser(Uri[] result) {
        if (fileCallback != null) fileCallback.onReceiveValue(result);
        fileCallback = null;
    }

    @Override
    public void onRequestPermissionsResult(int code, String[] perms, int[] res) {
        super.onRequestPermissionsResult(code, perms, res);
        if (code == REQ_PERM_WEB) {
            PermissionRequest r = pendingWebReq;
            pendingWebReq = null;
            if (r != null) {
                if (res.length > 0 && res[0] == PackageManager.PERMISSION_GRANTED) r.grant(new String[]{PermissionRequest.RESOURCE_VIDEO_CAPTURE});
                else r.deny();
            }
            return;
        }
        if (code == REQ_PERM_SHOT) {
            WebChromeClient.FileChooserParams p = pendingParams;
            pendingParams = null;
            boolean ok = res.length > 0 && res[0] == PackageManager.PERMISSION_GRANTED;
            if (!(ok && takePhoto(p))) pickFile(p);
        }
    }

    @Override
    protected void onActivityResult(int req, int result, Intent data) {
        if (req == IntentIntegrator.REQUEST_CODE) {
            IntentResult r = IntentIntegrator.parseActivityResult(req, result, data);
            synchronized (scanLock) {
                if (r != null && r.getContents() != null) {
                    scanStatus = "ok";
                    scanText = r.getContents();
                } else if (data != null && data.hasExtra(Intents.Scan.MISSING_CAMERA_PERMISSION)) {
                    scanStatus = "nocamera";
                } else {
                    scanStatus = "cancel";
                }
            }
            return;
        }
        if (req == REQ_SHOT) {
            if (result == RESULT_OK && shotFile != null && shotFile.length() > 0) {
                finishChooser(new Uri[]{shotUri});
            } else if (result == RESULT_OK && data != null && data.getData() != null) {
                finishChooser(new Uri[]{data.getData()});
            } else {
                finishChooser(null);
            }
            return;
        }
        if (req == REQ_FILE) {
            Uri u = (result == RESULT_OK && data != null) ? data.getData() : null;
            finishChooser(u == null ? null : new Uri[]{u});
            return;
        }
        super.onActivityResult(req, result, data);
    }

    // ---------- WebView ----------

    class Chrome extends WebChromeClient {
        // กล้องสดในหน้าเว็บ: ถ่ายรูปและสแกน QR ในแอปเลย ไม่ต้องสลับไปแอปกล้อง
        // (แท็บเล็ตแรมน้อยมักปิดแอปนี้ทิ้งตอนเปิดแอปกล้อง ทำให้แอปเด้ง)
        @Override
        public void onPermissionRequest(PermissionRequest req) {
            ui.post(() -> {
                boolean video = false;
                for (String r : req.getResources()) if (PermissionRequest.RESOURCE_VIDEO_CAPTURE.equals(r)) video = true;
                Uri home = Uri.parse(url());
                boolean ours = req.getOrigin() != null && home.getHost() != null && home.getHost().equals(req.getOrigin().getHost());
                if (!video || !ours) { req.deny(); return; }
                if (checkSelfPermission(Manifest.permission.CAMERA) == PackageManager.PERMISSION_GRANTED) {
                    req.grant(new String[]{PermissionRequest.RESOURCE_VIDEO_CAPTURE});
                } else {
                    if (pendingWebReq != null) pendingWebReq.deny();
                    pendingWebReq = req;
                    requestPermissions(new String[]{Manifest.permission.CAMERA}, REQ_PERM_WEB);
                }
            });
        }

        @Override
        public boolean onShowFileChooser(WebView v, ValueCallback<Uri[]> cb, FileChooserParams params) {
            if (fileCallback != null) fileCallback.onReceiveValue(null);
            fileCallback = cb;
            openChooser(params);
            return true;
        }
    }

    class Client extends WebViewClient {
        @Override
        public boolean shouldOverrideUrlLoading(WebView v, WebResourceRequest req) {
            Uri u = req.getUrl();
            String sch = u.getScheme();
            if ("http".equals(sch) || "https".equals(sch)) return false;
            try {
                startActivity(new Intent(Intent.ACTION_VIEW, u));
            } catch (Exception ignored) { }
            return true;
        }

        @Override
        public void onReceivedError(WebView v, WebResourceRequest req, WebResourceError err) {
            if (req.isForMainFrame()) showOffline();
        }
    }

    private void showOffline() {
        String html = "<html><head><meta name=viewport content='width=device-width,initial-scale=1'></head>"
                + "<body style='font-family:sans-serif;background:#FCF9E8;color:#1E6B58;"
                + "display:flex;flex-direction:column;align-items:center;justify-content:center;height:100vh;margin:0'>"
                + "<h2>ต่ออินเทอร์เน็ตไม่ได้</h2><p>เช็ก Wi-Fi แล้วกดลองใหม่</p>"
                + "<button onclick='location.href=\"" + url().replace("\"", "") + "\"' "
                + "style='font-size:22px;padding:14px 32px;border:0;border-radius:12px;background:#1E6B58;color:#fff'>"
                + "ลองใหม่</button></body></html>";
        web.loadDataWithBaseURL(null, html, "text/html", "utf-8", null);
    }
}
