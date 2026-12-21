package io.github.flizzywine.dshtavern.bionic;

import android.app.Activity;
import android.app.AlertDialog;
import android.content.res.ColorStateList;
import android.content.res.Configuration;
import android.graphics.Color;
import android.graphics.Typeface;
import android.graphics.drawable.Drawable;
import android.graphics.drawable.GradientDrawable;
import android.graphics.drawable.StateListDrawable;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.text.InputType;
import android.util.TypedValue;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.view.Window;
import android.view.WindowManager;
import android.widget.Button;
import android.widget.EditText;
import android.widget.LinearLayout;
import android.widget.ProgressBar;
import android.widget.RadioButton;
import android.widget.RadioGroup;
import android.widget.ScrollView;
import android.widget.TextView;

import org.json.JSONArray;
import org.json.JSONObject;

import java.text.SimpleDateFormat;
import java.util.Date;
import java.util.Locale;
import java.util.TimeZone;

/**
 * 云端存档原生页：解锁/创建 vault、查看存档列表、上传为新存档、用所选存档（云端或本机备份）恢复。
 * 页面退出不终止任务；重新进入按 SyncRunner 的静态状态恢复进度与等待确认。
 */
public final class CloudArchiveActivity extends Activity {
    private static final long POLL_MS = 250L;

    private final Handler handler = new Handler(Looper.getMainLooper());
    private boolean resumed;
    private boolean unlocked;

    private LinearLayout authPanel, mainPanel, statusBox;
    private EditText serverUrlInput, tokenInput;
    private Button authButton;
    private TextView authStatus;
    private Button uploadButton, refreshButton, restoreButton, cancelButton, relockButton;
    private RadioGroup listGroup;
    private TextView statusText, progressText, listHint;
    private ProgressBar progressBar;
    private JSONObject listData;
    private JSONObject lastSnapshot = new JSONObject();
    private String selectedKind;
    private String selectedId;
    private String currentStatus = "";
    private boolean pendingRefresh;
    private long lastRevision = -1;
    private long lastResultAt;
    private AlertDialog engineDialog;
    private String answeredConfirmId;
    private boolean busyDialog;
    private boolean darkMode;
    private int BG, CARD, TRACK, HAIRLINE, INK, MUTED, ACCENT;

    private final Runnable poll = new Runnable() {
        @Override
        public void run() {
            if (!resumed) return;
            try {
                applySnapshot(SyncRunner.snapshot());
            } catch (Throwable ignored) {
            }
            handler.postDelayed(this, POLL_MS);
        }
    };

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        getWindow().addFlags(WindowManager.LayoutParams.FLAG_SECURE);
        darkMode = resolveDarkMode(getResources().getConfiguration());
        applyPalette(darkMode);
        buildUi();
        applyChrome();
        JSONObject snap = SyncRunner.snapshot();
        lastSnapshot = snap;
        JSONObject last = snap.optJSONObject("lastResult");
        lastResultAt = last != null ? last.optLong("at", 0L) : 0L;
        unlocked = new SyncSecretStore(this).load() != null;
        if (unlocked) {
            currentStatus = "已解锁。点「查看存档列表」查看可恢复的存档。";
            showMain();
            if (!snap.optBoolean("running", false)) submitList();
        } else {
            currentStatus = "填写访问令牌后，点「进入云端存档」。";
            showAuth();
        }
        applySnapshot(snap);
    }

    @Override
    protected void onResume() {
        super.onResume();
        resumed = true;
        handler.removeCallbacks(poll);
        handler.post(poll);
    }

    @Override
    protected void onPause() {
        resumed = false;
        handler.removeCallbacks(poll);
        super.onPause();
    }

    @Override
    protected void onDestroy() {
        handler.removeCallbacks(poll);
        if (engineDialog != null && engineDialog.isShowing()) engineDialog.dismiss();
        engineDialog = null;
        super.onDestroy();
    }

    @Override
    public void onConfigurationChanged(Configuration newConfig) {
        super.onConfigurationChanged(newConfig);
        if (resolveDarkMode(newConfig) != darkMode) recreate();
    }

    // ---------------------------------------------------------------- layout

    private boolean resolveDarkMode(Configuration cfg) {
        String mode = getSharedPreferences(TavernService.PREFS, MODE_PRIVATE)
                .getString("launcherTheme", "system");
        if ("dark".equals(mode)) return true;
        if ("light".equals(mode)) return false;
        return cfg != null && (cfg.uiMode & Configuration.UI_MODE_NIGHT_MASK) == Configuration.UI_MODE_NIGHT_YES;
    }

    private void applyPalette(boolean dark) {
        if (dark) {
            BG = 0xff181715;
            CARD = 0xff252320;
            TRACK = 0xff302c28;
            HAIRLINE = 0xff34302b;
            INK = 0xfffaf9f5;
            MUTED = 0xffa09d96;
            ACCENT = 0xffd4896c;
        } else {
            BG = 0xfffaf9f5;
            CARD = 0xffffffff;
            TRACK = 0xfff3eae2;
            HAIRLINE = 0xffe9e1d8;
            INK = 0xff29201a;
            MUTED = 0xff8a8178;
            ACCENT = 0xffc27d5d;
        }
    }

    private void applyChrome() {
        Window window = getWindow();
        window.setStatusBarColor(BG);
        window.setNavigationBarColor(BG);
        View decor = window.getDecorView();
        int flags = decor.getSystemUiVisibility();
        int lightBars = View.SYSTEM_UI_FLAG_LIGHT_STATUS_BAR | View.SYSTEM_UI_FLAG_LIGHT_NAVIGATION_BAR;
        decor.setSystemUiVisibility(darkMode ? (flags & ~lightBars) : (flags | lightBars));
    }

    private int dp(int value) {
        return Math.round(value * getResources().getDisplayMetrics().density);
    }

    private GradientDrawable shape(int fill, int stroke, float radiusDp) {
        GradientDrawable g = new GradientDrawable();
        g.setColor(fill);
        g.setCornerRadius(dp(Math.round(radiusDp)));
        if (stroke != 0) g.setStroke(dp(1), stroke);
        return g;
    }

    private Drawable pressable(int fill, int stroke, float radiusDp) {
        StateListDrawable s = new StateListDrawable();
        s.addState(new int[]{android.R.attr.state_pressed}, shape(blend(fill, INK, 0.06f), stroke, radiusDp));
        s.addState(new int[]{-android.R.attr.state_enabled}, shape(blend(fill, BG, 0.5f), stroke, radiusDp));
        s.addState(new int[]{}, shape(fill, stroke, radiusDp));
        return s;
    }

    private static int blend(int a, int b, float t) {
        int r = Math.round(Color.red(a) + (Color.red(b) - Color.red(a)) * t);
        int g = Math.round(Color.green(a) + (Color.green(b) - Color.green(a)) * t);
        int bl = Math.round(Color.blue(a) + (Color.blue(b) - Color.blue(a)) * t);
        return Color.rgb(r, g, bl);
    }

    private AlertDialog.Builder dialogBuilder() {
        int theme = darkMode
                ? android.R.style.Theme_DeviceDefault_Dialog_Alert
                : android.R.style.Theme_DeviceDefault_Light_Dialog_Alert;
        return new AlertDialog.Builder(this, theme);
    }

    private void styleDialogButtons(AlertDialog dialog) {
        if (dialog == null) return;
        Button positive = dialog.getButton(AlertDialog.BUTTON_POSITIVE);
        if (positive != null) {
            positive.setTextColor(ACCENT);
            positive.setTypeface(Typeface.create("sans-serif-medium", Typeface.BOLD));
        }
        Button negative = dialog.getButton(AlertDialog.BUTTON_NEGATIVE);
        if (negative != null) negative.setTextColor(MUTED);
        Button neutral = dialog.getButton(AlertDialog.BUTTON_NEUTRAL);
        if (neutral != null) neutral.setTextColor(ACCENT);
    }

    private LinearLayout column() {
        LinearLayout layout = new LinearLayout(this);
        layout.setOrientation(LinearLayout.VERTICAL);
        layout.setLayoutParams(new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));
        return layout;
    }

    private TextView text(String value, float sizeSp, boolean bold, boolean secondary) {
        TextView view = new TextView(this);
        view.setText(value);
        view.setTextSize(TypedValue.COMPLEX_UNIT_SP, sizeSp);
        view.setTextColor(secondary ? MUTED : INK);
        view.setLineSpacing(dp(2), 1f);
        if (bold) view.setTypeface(Typeface.create("sans-serif-medium", Typeface.BOLD));
        return view;
    }

    private EditText field(String hint, boolean password) {
        EditText input = new EditText(this);
        input.setHint(hint);
        input.setSingleLine(true);
        input.setSaveEnabled(false);
        input.setImportantForAutofill(View.IMPORTANT_FOR_AUTOFILL_NO);
        input.setTextSize(TypedValue.COMPLEX_UNIT_SP, 15);
        input.setTextColor(INK);
        input.setHintTextColor(MUTED);
        input.setBackground(shape(TRACK, 0, 10));
        input.setPadding(dp(12), dp(10), dp(12), dp(10));
        input.setMinHeight(dp(46));
        int type = InputType.TYPE_CLASS_TEXT;
        if (password) type |= InputType.TYPE_TEXT_VARIATION_PASSWORD;
        else type |= InputType.TYPE_TEXT_VARIATION_URI;
        input.setInputType(type);
        return input;
    }

    private Button baseButton(String label) {
        Button button = new Button(this);
        button.setText(label);
        button.setAllCaps(false);
        button.setStateListAnimator(null);
        button.setElevation(0);
        button.setMinWidth(0);
        button.setMinHeight(0);
        button.setMinimumHeight(0);
        button.setHapticFeedbackEnabled(false);
        button.setTextColor(INK);
        button.setPadding(dp(14), 0, dp(14), 0);
        return button;
    }

    private Button primaryButton(String label) {
        Button button = baseButton(label);
        button.setTextSize(TypedValue.COMPLEX_UNIT_SP, 17);
        button.setTypeface(Typeface.create("sans-serif-medium", Typeface.BOLD));
        button.setBackground(pressable(CARD, HAIRLINE, 14));
        button.setMinHeight(dp(54));
        button.setMinimumHeight(dp(54));
        return button;
    }

    private Button secondaryButton(String label) {
        Button button = baseButton(label);
        button.setTextSize(TypedValue.COMPLEX_UNIT_SP, 14);
        button.setBackground(pressable(CARD, HAIRLINE, 12));
        button.setMinHeight(dp(42));
        button.setMinimumHeight(dp(42));
        return button;
    }

    private LinearLayout.LayoutParams matchWrap(int topMargin) {
        LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        lp.topMargin = dp(topMargin);
        return lp;
    }

    private void buildUi() {
        ScrollView scroll = new ScrollView(this);
        scroll.setFillViewport(true);
        scroll.setBackgroundColor(BG);
        LinearLayout root = column();
        root.setPadding(dp(20), dp(18), dp(20), dp(28));
        root.setBackgroundColor(BG);
        scroll.addView(root);

        TextView title = text("云端存档", 24, true, false);
        root.addView(title);
        TextView intro = text("备份和恢复酒馆数据。填写服务器地址和访问令牌后即可使用。", 13, false, true);
        intro.setPadding(0, dp(6), 0, dp(10));
        root.addView(intro);

        authPanel = column();
        authPanel.setBackground(shape(CARD, HAIRLINE, 16));
        authPanel.setPadding(dp(16), dp(14), dp(16), dp(12));
        authPanel.addView(text("服务器地址", 13, false, true), matchWrap(8));
        serverUrlInput = field("https://example.com/cloud-save", false);
        serverUrlInput.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_URI);
        authPanel.addView(serverUrlInput, matchWrap(4));
        authPanel.addView(text("访问令牌", 13, false, true), matchWrap(12));
        tokenInput = field("填写访问令牌", true);
        authPanel.addView(tokenInput, matchWrap(4));
        authButton = primaryButton("进入云端存档");
        authButton.setOnClickListener(v -> onAuthClick());
        authPanel.addView(authButton, matchWrap(16));
        authStatus = text("", 13, false, true);
        authStatus.setPadding(0, dp(8), 0, 0);
        authPanel.addView(authStatus);
        root.addView(authPanel, matchWrap(8));

        mainPanel = column();
        mainPanel.setBackground(shape(CARD, HAIRLINE, 16));
        mainPanel.setPadding(dp(16), dp(14), dp(16), dp(12));
        uploadButton = primaryButton("上传为新存档");
        uploadButton.setOnClickListener(v -> onUploadClick());
        mainPanel.addView(uploadButton, matchWrap(10));
        refreshButton = secondaryButton("查看存档列表");
        refreshButton.setOnClickListener(v -> {
            if (unlocked && !SyncRunner.isRunning()) {
                currentStatus = "正在刷新存档列表…";
                submitList();
            }
        });
        mainPanel.addView(refreshButton, matchWrap(8));

        TextView listTitle = text("存档列表（选择要恢复的存档）", 13, false, true);
        listTitle.setPadding(0, dp(18), 0, dp(4));
        mainPanel.addView(listTitle);
        listGroup = new RadioGroup(this);
        listGroup.setOrientation(RadioGroup.VERTICAL);
        mainPanel.addView(listGroup, matchWrap(0));
        listHint = text("点「查看存档列表」查看云端和本机存档。", 13, false, true);
        listHint.setPadding(0, dp(8), 0, 0);
        mainPanel.addView(listHint);
        restoreButton = secondaryButton("用所选存档恢复");
        restoreButton.setOnClickListener(v -> onRestoreClick());
        mainPanel.addView(restoreButton, matchWrap(8));

        relockButton = secondaryButton("更换访问令牌");
        relockButton.setTextSize(TypedValue.COMPLEX_UNIT_SP, 13);
        relockButton.setTextColor(MUTED);
        relockButton.setOnClickListener(v -> {
            if (SyncRunner.isRunning()) return;
            showConfirm("更换访问令牌", "将清除本机保存的访问令牌，云端存档不受影响。继续吗？", "继续",
                    this::clearStoredLogin, null);
        });
        mainPanel.addView(relockButton, matchWrap(28));
        root.addView(mainPanel, matchWrap(8));

        statusBox = column();
        statusBox.setBackground(shape(CARD, HAIRLINE, 16));
        statusBox.setPadding(dp(16), dp(14), dp(16), dp(12));
        statusBox.setVisibility(View.GONE);
        progressBar = new ProgressBar(this, null, android.R.attr.progressBarStyleHorizontal);
        progressBar.setMax(100);
        progressBar.setProgressTintList(ColorStateList.valueOf(ACCENT));
        progressBar.setIndeterminateTintList(ColorStateList.valueOf(ACCENT));
        progressBar.setProgressBackgroundTintList(ColorStateList.valueOf(TRACK));
        statusBox.addView(progressBar, matchWrap(0));
        statusText = text("", 14, false, false);
        statusText.setPadding(0, dp(8), 0, 0);
        statusBox.addView(statusText);
        progressText = text("", 13, false, true);
        progressText.setPadding(0, dp(4), 0, 0);
        statusBox.addView(progressText);
        cancelButton = secondaryButton("取消");
        cancelButton.setOnClickListener(v -> {
            if (SyncRunner.isRunning()) {
                currentStatus = "正在取消…";
                TavernService.cancelSync(this);
            }
        });
        statusBox.addView(cancelButton, matchWrap(10));
        root.addView(statusBox, matchWrap(12));

        setContentView(scroll);
    }

    private void clearStoredLogin() {
        new SyncSecretStore(this).clear();
        unlocked = false;
        listData = null;
        selectedKind = null;
        selectedId = null;
        listGroup.removeAllViews();
        authStatus.setText("");
        tokenInput.setText("");
        currentStatus = "已清除本机保存的登录信息。再次进入需重新填写访问令牌。";
        showAuth();
        updateActionButtons(lastSnapshot);
    }

    private void showAuth() {
        authPanel.setVisibility(View.VISIBLE);
        mainPanel.setVisibility(View.GONE);
    }

    private void showMain() {
        authPanel.setVisibility(View.GONE);
        mainPanel.setVisibility(View.VISIBLE);
    }

    private void clearAuthFields() {
        tokenInput.setText("");
    }

    private void submitLocal(JSONObject request) {
        try {
            TavernService.submitSync(this, request);
        } catch (Throwable t) {
            authStatus.setText("无法打开云端存档，请重试。");
            currentStatus = "无法打开云端存档。";
            renderStatus(lastSnapshot);
        }
    }

    private void submitList() {
        if (!unlocked || SyncRunner.isRunning()) return;
        try {
            JSONObject request = new JSONObject();
            request.put("op", "list");
            TavernService.submitSync(this, request);
        } catch (Exception ignored) {
        }
    }

    private boolean busyWithTavernOrUpdate() {
        String phase = TavernService.phase;
        if (TavernService.activeTurnsCount > 0) {
            showInfo("酒馆正在生成", "请等当前内容生成完成后再试。");
            return true;
        }
        if ("preparing".equals(phase) || "starting".equals(phase) || "stopping".equals(phase)
                || "updating".equals(phase)) {
            showInfo("酒馆正忙", "请等酒馆启动或更新完成后再试。");
            return true;
        }
        String up = TavernService.updateState;
        if ("downloading".equals(up) || "updating".equals(up) || "installing".equals(up)) {
            showInfo("正在更新", "请等更新完成后再试。");
            return true;
        }
        return false;
    }

    private boolean isTavernRunning() {
        return "running".equals(TavernService.phase);
    }

    private void onAuthClick() {
        if (SyncRunner.isRunning()) return;
        String server = serverUrlInput.getText().toString().trim();
        if (server.isEmpty()) {
            authStatus.setText("请填写服务器地址。");
            return;
        }
        String token = tokenInput.getText().toString().trim();
        if (token.isEmpty()) {
            authStatus.setText("请填写访问令牌。");
            return;
        }
        try {
            JSONObject request = new JSONObject();
            request.put("op", "setup");
            request.put("serverUrl", server);
            request.put("token", token);
            authStatus.setText("正在连接云端存档…");
            submitLocal(request);
        } catch (Exception e) {
            authStatus.setText("请求无效，请重试。");
        }
    }

    private void onUploadClick() {
        if (!unlocked || SyncRunner.isRunning()) return;
        if (busyWithTavernOrUpdate()) return;
        if (isTavernRunning()) {
            showConfirm("先停止酒馆", "上传前会先停止酒馆，完成后不会自动启动。继续上传吗？",
                    "停止并上传", () -> submitUpload(true), null);
        } else {
            submitUpload(false);
        }
    }

    private void submitUpload(boolean stopConfirmed) {
        try {
            JSONObject request = new JSONObject();
            request.put("op", "upload");
            request.put("confirmedStop", stopConfirmed);
            currentStatus = "正在准备上传…";
            TavernService.submitSync(this, request);
        } catch (Exception e) {
            currentStatus = "无法启动上传。";
            showInfo("上传失败", "无法启动上传，请重试。");
        }
    }

    private void onRestoreClick() {
        if (!unlocked || SyncRunner.isRunning()) return;
        if (selectedKind == null || selectedId == null) {
            showInfo("未选择存档", "请先点「查看存档列表」，再选择要恢复的存档。");
            return;
        }
        if (busyWithTavernOrUpdate()) return;
        String targetLabel = selectedRowLabel();
        StringBuilder message = new StringBuilder();
        message.append("将用所选存档恢复：").append(targetLabel).append("\n\n");
        message.append("恢复会替换手机上的酒馆数据。恢复前会自动在手机上备份当前数据。");
        if (isTavernRunning()) message.append("\n\n恢复前会先停止酒馆，完成后不会自动启动。");
        message.append("\n\n继续恢复吗？");
        showConfirm("确认恢复", message.toString(), "恢复", () -> submitRestore(isTavernRunning()), null);
    }

    private void submitRestore(boolean stopConfirmed) {
        try {
            JSONObject request = new JSONObject();
            request.put("op", "restore");
            request.put("sourceKind", selectedKind);
            if ("local".equals(selectedKind)) request.put("localBackupId", selectedId);
            else request.put("snapshotId", selectedId);
            request.put("confirmedStop", stopConfirmed);
            currentStatus = "正在准备恢复…";
            TavernService.submitSync(this, request);
        } catch (Exception e) {
            currentStatus = "无法启动恢复。";
            showInfo("恢复失败", "无法启动恢复，请重试。");
        }
    }

    private String selectedRowLabel() {
        if ("local".equals(selectedKind)) return "本机备份";
        return "云端存档 " + selectedId;
    }

    // ---------------------------------------------------------------- state polling

    private void applySnapshot(JSONObject snap) {
        lastSnapshot = snap;
        boolean running = snap.optBoolean("running", false);
        lastRevision = snap.optLong("revision", 0L);

        JSONObject pending = snap.optJSONObject("pendingConfirm");
        if (running) maybeShowEngineConfirm(pending);
        else dismissEngineConfirm();

        JSONObject lastResult = snap.optJSONObject("lastResult");
        if (lastResult != null) {
            long at = lastResult.optLong("at", 0L);
            if (at > 0 && at != lastResultAt) {
                lastResultAt = at;
                handleResult(lastResult, snap);
            }
        }
        renderStatus(snap);
        updateActionButtons(snap);
    }

    private void updateActionButtons(JSONObject snap) {
        boolean running = snap.optBoolean("running", false);
        authButton.setEnabled(!running);
        uploadButton.setEnabled(unlocked && !running);
        refreshButton.setEnabled(unlocked && !running);
        restoreButton.setEnabled(unlocked && !running && selectedKind != null && selectedId != null);
        relockButton.setEnabled(unlocked && !running);
        if (running) {
            boolean allow = snap.optBoolean("cancelAllowed", true);
            cancelButton.setVisibility(View.VISIBLE);
            cancelButton.setEnabled(allow);
            cancelButton.setText(allow ? "取消" : "正在恢复数据…");
        } else {
            cancelButton.setVisibility(View.GONE);
            cancelButton.setEnabled(false);
        }
    }

    private void renderStatus(JSONObject snap) {
        boolean running = snap.optBoolean("running", false);
        if (!running) {
            progressBar.setVisibility(View.GONE);
            progressText.setText("");
            String text = currentStatus;
            String restartNote = TavernService.syncRestartNote;
            if (restartNote != null && !restartNote.trim().isEmpty()) {
                text = text.trim().isEmpty() ? restartNote : text + "\n" + restartNote;
            }
            statusText.setText(text);
            statusBox.setVisibility(text.trim().isEmpty() ? View.GONE : View.VISIBLE);
            return;
        }
        statusBox.setVisibility(View.VISIBLE);
        progressBar.setVisibility(View.VISIBLE);
        String phase = snap.optString("state", "running");
        JSONObject pending = snap.optJSONObject("pendingConfirm");
        JSONObject progress = snap.optJSONObject("progress");
        String op = snap.optString("op", "");
        String phaseName = progress != null ? progress.optString("phase", "") : "";
        String label = phaseLabel(op, phaseName, phase);
        String detail = "";
        boolean indeterminate = true;
        int percent = 0;
        if (pending != null) {
            label = "等待确认";
            detail = pending.optString("message", "");
            progressBar.setIndeterminate(false);
            progressBar.setProgress(100);
        } else if ("apply".equals(phaseName)) {
            indeterminate = false;
            percent = 100;
            detail = "正在恢复手机数据，请保持应用打开。";
        } else if (progress != null) {
            int total = progress.optInt("total", 0);
            int done = progress.optInt("done", 0);
            long bytes = progress.optLong("uploadedBytes", 0L);
            if (total > 0) {
                indeterminate = false;
                percent = Math.max(0, Math.min(100, (int) Math.round(done * 100.0 / total)));
                detail = done + " / " + total;
                if (bytes > 0) detail += " · " + formatBytes(bytes);
            } else if ("staged".equals(phaseName)) {
                int files = progress.optInt("files", 0);
                detail = "已处理 " + files + " 个文件";
            }
        }
        progressBar.setIndeterminate(indeterminate);
        if (!indeterminate) progressBar.setProgress(percent);
        statusText.setText(label);
        progressText.setText(detail);
    }

    private String phaseLabel(String op, String phaseName, String state) {
        if ("waiting.confirm".equals(state)) return "等待确认";
        if ("scan".equals(phaseName)) {
            return "restore".equals(op) ? "备份当前数据" : "读取手机数据";
        }
        if ("local-backup".equals(phaseName)) return "备份当前数据";
        if ("encrypt".equals(phaseName)) return "备份当前数据";
        if ("upload".equals(phaseName)) return "上传存档";
        if ("staged".equals(phaseName)) return "准备恢复数据";
        if ("manifest".equals(phaseName)) return "保存存档";
        if ("apply".equals(phaseName)) return "恢复手机数据";
        if ("setup".equals(op)) return "创建云端存档";
        if ("unlock".equals(op)) return "解锁云端存档";
        if ("list".equals(op)) return "查看存档列表";
        if ("upload".equals(op)) return "准备上传…";
        if ("restore".equals(op)) return "准备恢复…";
        return "正在处理…";
    }

    private void handleResult(JSONObject result, JSONObject snap) {
        String op = result.optString("op", "");
        boolean ok = result.optBoolean("ok", false);
        JSONObject data = result.optJSONObject("data");
        JSONObject error = result.optJSONObject("error");
        String code = error != null ? error.optString("code", "") : "";
        String message = error != null ? error.optString("message", "同步操作失败") : "";

        if ("setup".equals(op) || "unlock".equals(op)) {
            if (ok) {
                String status = data != null ? data.optString("status", "") : "";
                if ("cancelled".equals(status)) {
                    authStatus.setText("已取消。");
                    return;
                }
                unlocked = true;
                clearAuthFields();
                authStatus.setText("");
                currentStatus = "已连接。正在刷新存档列表…";
                showMain();
                pendingRefresh = true;
                maybeRefreshAfterResult();
            } else {
                unlocked = false;
                if ("SECRET_STORE_FAILED".equals(code)) {
                    authStatus.setText("已连接，但无法保存登录信息。请重新进入。");
                } else {
                    authStatus.setText(message);
                }
                showAuth();
            }
            return;
        }
        if ("list".equals(op)) {
            if (ok && data != null) {
                listData = data;
                int count = data.optJSONArray("snapshots") != null ? data.optJSONArray("snapshots").length() : 0;
                currentStatus = "找到 " + count + " 份云端存档。";
                renderList();
            } else {
                currentStatus = "无法刷新存档列表。";
                if (!"CANCELLED".equals(code)) {
                    showInfo("刷新失败", (message.isEmpty() ? "无法读取存档列表。" : message) + "\n\n手机上的数据未改变。");
                }
            }
            pendingRefresh = false;
            return;
        }
        if ("upload".equals(op)) {
            if (ok && data != null) {
                String status = data.optString("status", "");
                if ("uploaded".equals(status)) {
                    currentStatus = "上传完成，已保存到云端。";
                    pendingRefresh = true;
                } else if ("identical".equals(status)) {
                    currentStatus = "当前数据与云端存档一致，无需上传。";
                    pendingRefresh = true;
                } else {
                    currentStatus = "已取消上传，云端存档未改变。";
                }
                maybeRefreshAfterResult();
            } else if ("CANCELLED".equals(code)) {
                currentStatus = "已取消上传，云端存档未改变。";
            } else {
                currentStatus = "上传失败，云端存档未改变。";
                showInfo("上传失败", (message.isEmpty() ? "上传未完成。" : message) + "\n\n云端存档未改变，可以重试。");
            }
            return;
        }
        if ("restore".equals(op)) {
            if (ok && data != null) {
                if ("identical".equals(data.optString("status", ""))) {
                    currentStatus = "手机上的数据与所选存档一致，无需恢复。";
                } else {
                    currentStatus = "恢复完成。";
                    pendingRefresh = true;
                    maybeRefreshAfterResult();
                }
            } else if ("CANCELLED".equals(code)) {
                currentStatus = "已取消恢复，手机数据未改变。";
            } else {
                currentStatus = "恢复未完成。";
                String hint;
                if ("APPLY_AND_RECOVERY_FAILED".equals(code)) {
                    hint = "恢复过程中出现问题。请不要启动酒馆；重新打开本页或重启应用后会先恢复到恢复前的状态。";
                } else {
                    hint = "手机上的数据未改变，可以重试。";
                }
                showInfo("恢复未完成", (message.isEmpty() ? "恢复未完成。" : message) + "\n\n" + hint);
            }
            return;
        }
        if (!ok && !"CANCELLED".equals(code)) {
            showInfo("操作失败", message.isEmpty() ? "操作失败。" : message);
        }
    }

    private void maybeRefreshAfterResult() {
        if (!pendingRefresh || !unlocked) return;
        if (SyncRunner.isRunning()) return;
        pendingRefresh = false;
        submitList();
    }

    // ---------------------------------------------------------------- list

    private void renderList() {
        listGroup.removeAllViews();
        selectedKind = null;
        selectedId = null;
        if (listData == null) {
            listHint.setText("点「查看存档列表」查看云端和本机存档。");
            listHint.setVisibility(View.VISIBLE);
            updateActionButtons(lastSnapshot);
            return;
        }
        JSONArray snapshots = listData.optJSONArray("snapshots");
        JSONArray locals = listData.optJSONArray("localBackups");
        JSONObject baseline = listData.optJSONObject("baseline");
        String baselineKind = baseline != null ? baseline.optString("kind", "") : "";
        String baselineId = baseline != null ? baseline.optString("id", "") : "";
        int rows = 0;
        if (locals != null && locals.length() > 0) {
            addSectionLabel("本机备份");
            for (int i = 0; i < locals.length(); i++) {
                JSONObject item = locals.optJSONObject(i);
                if (item == null) continue;
                addRow("local", item, baselineKind, baselineId);
                rows++;
            }
        }
        if (snapshots != null && snapshots.length() > 0) {
            addSectionLabel("云端存档");
            for (int i = 0; i < snapshots.length(); i++) {
                JSONObject item = snapshots.optJSONObject(i);
                if (item == null) continue;
                addRow("cloud", item, baselineKind, baselineId);
                rows++;
            }
        }
        if (rows == 0) {
            listHint.setText("还没有云端存档或本机备份。");
            listHint.setVisibility(View.VISIBLE);
        } else {
            listHint.setVisibility(View.GONE);
        }
        updateActionButtons(lastSnapshot);
    }

    private void addSectionLabel(String value) {
        TextView label = text(value, 12, true, true);
        label.setPadding(0, dp(10), 0, dp(2));
        listGroup.addView(label);
    }

    private void addRow(String kind, JSONObject item, String baselineKind, String baselineId) {
        String id = item.optString("id", "");
        boolean compatible = !"cloud".equals(kind) || item.optBoolean("compatible", true);
        boolean isBaseline = id.equals(baselineId) && kind.equals(baselineKind);
        RadioButton row = new RadioButton(this);
        row.setId(View.generateViewId());
        row.setText(rowText(kind, item, isBaseline, compatible));
        row.setTextSize(TypedValue.COMPLEX_UNIT_SP, 13);
        row.setTextColor(INK);
        row.setButtonTintList(new ColorStateList(
                new int[][]{{android.R.attr.state_checked}, {}},
                new int[]{ACCENT, MUTED}));
        row.setPadding(0, dp(6), 0, dp(6));
        row.setEnabled(compatible);
        row.setTag(kind + ":" + id);
        if (compatible) {
            row.setOnClickListener(v -> {
                selectedKind = kind;
                selectedId = id;
                updateActionButtons(lastSnapshot);
            });
        }
        listGroup.addView(row, new RadioGroup.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));
        if (isBaseline && compatible) {
            row.setChecked(true);
            selectedKind = kind;
            selectedId = id;
        }
    }

    private String rowText(String kind, JSONObject item, boolean baseline, boolean compatible) {
        JSONObject summary = item.optJSONObject("summary");
        String time = formatTime("local".equals(kind) ? item.optString("createdAt", "") : item.optString("committedAt", ""));
        String source;
        if ("local".equals(kind)) source = "本机备份";
        else source = sourceLabel(item.optString("source", ""));
        long bytes = 0L;
        if ("cloud".equals(kind)) {
            bytes = item.optLong("cipherBytes", 0L) + item.optLong("manifestSize", 0L);
        }
        if (bytes <= 0 && summary != null) bytes = summary.optLong("bytes", 0L);
        StringBuilder sb = new StringBuilder();
        sb.append(time).append(" · ").append(source).append(" · ").append(formatBytes(bytes));
        sb.append('\n').append(summaryLine(summary));
        if (!compatible) sb.append("\n版本不兼容，无法恢复");
        return sb.toString();
    }

    private String summaryLine(JSONObject summary) {
        if (summary == null) return "暂无内容";
        StringBuilder sb = new StringBuilder();
        sb.append("聊天 ").append(summary.optInt("chats", 0));
        sb.append(" · 角色卡 ").append(summary.optInt("cards", 0));
        sb.append(" · 世界书 ").append(summary.optInt("worldbooks", 0));
        sb.append(" · 预设 ").append(summary.optInt("presets", 0));
        return sb.toString();
    }

    private String sourceLabel(String source) {
        if ("phone_upload".equals(source) || "pc_upload".equals(source) || "local_upload".equals(source)) return "本地上传";
        if ("vps_initial".equals(source) || "initial_import".equals(source)) return "初始导入";
        if ("local_backup".equals(source)) return "本机备份";
        if (source == null || source.isEmpty()) return "未知来源";
        return source;
    }

    private String formatTime(String iso) {
        if (iso == null || iso.isEmpty()) return "时间未知";
        try {
            SimpleDateFormat parser = new SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ss.SSS'Z'", Locale.ROOT);
            parser.setTimeZone(TimeZone.getTimeZone("UTC"));
            Date date = parser.parse(iso);
            SimpleDateFormat local = new SimpleDateFormat("yyyy-MM-dd HH:mm", Locale.ROOT);
            return local.format(date);
        } catch (Throwable t) {
            return iso;
        }
    }

    private String formatBytes(long bytes) {
        if (bytes < 0) bytes = 0;
        if (bytes < 1024) return bytes + " B";
        double value = bytes;
        String[] units = {"KB", "MB", "GB", "TB"};
        int unit = -1;
        do {
            value /= 1024.0;
            unit++;
        } while (value >= 1024.0 && unit < units.length - 1);
        return String.format(Locale.ROOT, "%.1f %s", value, units[unit]);
    }

    // ---------------------------------------------------------------- dialogs

    private void secureWindow(Window window) {
        if (window != null) window.addFlags(WindowManager.LayoutParams.FLAG_SECURE);
    }

    private void maybeShowEngineConfirm(JSONObject pending) {
        if (pending == null) return;
        String id = pending.optString("id", "");
        if (id.isEmpty() || id.equals(answeredConfirmId)) return;
        if (engineDialog != null && engineDialog.isShowing()) return;
        answeredConfirmId = id;
        String title = "确认上传";
        String message = pending.optString("message", "");
        AlertDialog.Builder builder = dialogBuilder();
        builder.setTitle(title);
        builder.setMessage(message);
        builder.setCancelable(false);
        builder.setPositiveButton("继续", (dialog, which) -> {
            TavernService.sendSyncAnswer(this, id, true);
        });
        builder.setNegativeButton("取消", (dialog, which) -> {
            TavernService.sendSyncAnswer(this, id, false);
        });
        try {
            engineDialog = builder.show();
            styleDialogButtons(engineDialog);
            secureWindow(engineDialog.getWindow());
        } catch (Throwable ignored) {
            engineDialog = null;
        }
    }

    private void dismissEngineConfirm() {
        if (engineDialog != null && engineDialog.isShowing()) {
            try {
                engineDialog.dismiss();
            } catch (Throwable ignored) {
            }
        }
        engineDialog = null;
        answeredConfirmId = null;
    }

    private void showConfirm(String title, String message, String positiveLabel, Runnable onPositive, Runnable onNegative) {
        AlertDialog.Builder builder = dialogBuilder();
        builder.setTitle(title);
        builder.setMessage(message);
        builder.setCancelable(false);
        builder.setPositiveButton(positiveLabel, (dialog, which) -> {
            if (onPositive != null) onPositive.run();
        });
        builder.setNegativeButton("取消", (dialog, which) -> {
            if (onNegative != null) onNegative.run();
        });
        AlertDialog dialog = builder.show();
        styleDialogButtons(dialog);
        secureWindow(dialog.getWindow());
    }

    private void showInfo(String title, String message) {
        AlertDialog.Builder builder = dialogBuilder();
        builder.setTitle(title);
        builder.setMessage(message);
        builder.setPositiveButton("知道了", null);
        AlertDialog dialog = builder.show();
        styleDialogButtons(dialog);
        secureWindow(dialog.getWindow());
    }
}
