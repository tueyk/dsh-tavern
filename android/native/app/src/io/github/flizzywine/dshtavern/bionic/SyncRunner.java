package io.github.flizzywine.dshtavern.bionic;

import android.content.Context;
import android.content.res.AssetManager;
import android.system.Os;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.BufferedInputStream;
import java.io.BufferedWriter;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStreamWriter;
import java.io.Writer;
import java.nio.charset.StandardCharsets;
import java.nio.file.FileVisitResult;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.SimpleFileVisitor;
import java.nio.file.StandardCopyOption;
import java.nio.file.attribute.BasicFileAttributes;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.text.SimpleDateFormat;
import java.util.ArrayList;
import java.util.Collections;
import java.util.Date;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.TreeMap;
import java.util.UUID;
import java.util.concurrent.TimeUnit;

/**
 * 云端存档引擎子进程管理器：解包 assets/sync-engine、启动 Node 引擎、解析 NDJSON 事件、
 * 等待确认/转发取消、维护界面可读的内存状态，以及本机恢复日志/暂存目录/孤立安全备份的启动清理。
 * 令牌、恢复密钥、主密钥只通过 stdin 首帧或 secret 行传递，不写入日志、静态界面状态或 Intent。
 */
final class SyncRunner {
    private static final Object VIEW_LOCK = new Object();
    private static final Object STDIN_LOCK = new Object();
    private static final Object QUEUE_LOCK = new Object();
    private static final String LOG_TAG = "sync";
    private static final int MAX_ENGINE_STDOUT_BYTES = 16 * 1024 * 1024;

    // ---- 界面/服务只读的共享状态（Activity 与 TavernService 在同一进程） ----
    private static volatile boolean running;
    private static volatile String state = "idle";
    private static volatile String currentOp = "";
    private static volatile JSONObject progress;
    private static volatile JSONObject pendingConfirm;
    private static volatile JSONObject lastResult;
    private static volatile boolean cancelAllowed;
    private static volatile long revision;
    private static volatile boolean cancelRequested;
    private static JSONObject queuedRequest;

    private final Context app;
    private final File filesDir;
    private final File syncRoot;
    private final File stateDir;
    private final File stagingDir;
    private final File localStoreDir;
    private final File cacheDir;
    private final File logsDir;
    private final File stateFile;
    private final File journalFile;
    private final File rollbackRoot;
    private final File programRoot;
    private final File dshHome;
    private final File appRoot;
    private final File homeDir;
    private String currentTaskId = "";
    private long currentTaskStartedAt = 0;

    private volatile Process engineProcess;
    private Writer engineStdin;
    private volatile boolean applyPhase;
    private volatile File currentWorkDir;
    private volatile File currentRollbackDir;

    SyncRunner(Context context) {
        this.app = context.getApplicationContext();
        this.filesDir = app.getFilesDir();
        this.syncRoot = new File(filesDir, "sync");
        this.stateDir = new File(syncRoot, "state");
        this.stagingDir = new File(syncRoot, "staging");
        this.localStoreDir = new File(syncRoot, "local-snapshots");
        this.cacheDir = new File(syncRoot, "cache/cloud-chunks");
        this.logsDir = new File(syncRoot, "logs");
        this.stateFile = new File(stateDir, "sync-state.json");
        this.journalFile = new File(stateDir, "apply-journal.json");
        this.rollbackRoot = new File(stateDir, "apply-rollback");
        this.programRoot = new File(filesDir, "t");
        this.homeDir = new File(programRoot, "home");
        this.dshHome = new File(homeDir, ".dsh-tavern");
        this.appRoot = new File(programRoot, "src");
        prepareDirs();
    }

    // ------------------------------------------------------------ static view / queue

    static synchronized void enqueueRequest(JSONObject request) {
        if (request == null) return;
        queuedRequest = copyJson(request);
    }

    static synchronized JSONObject takeQueuedRequest() {
        JSONObject value = queuedRequest;
        queuedRequest = null;
        return value;
    }

    static boolean isRunning() {
        return running;
    }

    static JSONObject snapshot() {
        synchronized (VIEW_LOCK) {
            JSONObject out = new JSONObject();
            try {
                out.put("revision", revision);
                out.put("running", running);
                out.put("state", state);
                out.put("op", currentOp);
                out.put("cancelAllowed", cancelAllowed);
                if (progress != null) out.put("progress", copyJson(progress));
                if (pendingConfirm != null) out.put("pendingConfirm", copyJson(pendingConfirm));
                if (lastResult != null) out.put("lastResult", copyJson(lastResult));
            } catch (Exception ignored) {
            }
            return out;
        }
    }

    static void clearFinishedResult() {
        synchronized (VIEW_LOCK) {
            if (!running) {
                lastResult = null;
                revision++;
            }
        }
    }

    static JSONObject readState(Context context) {
        JSONObject value = readStateStrict(context);
        if (value != null) return value;
        JSONObject out = new JSONObject();
        try {
            out.put("version", 1);
            out.put("visibleLocalBackupId", JSONObject.NULL);
            out.put("baseline", JSONObject.NULL);
        } catch (Exception ignored) {
        }
        return out;
    }

    /**
     * Startup gate: finish/rollback an interrupted apply (no keys needed), then clean staging,
     * rollback leftovers and temporary local snapshots. Never deletes the visible local backup.
     * Returns null when tavern can start, otherwise a short user-facing reason.
     */
    static String ensureStartable(Context context) {
        try {
            File journal = new File(new File(new File(context.getFilesDir(), "sync"), "state"),
                    "apply-journal.json");
            if (journal.isFile()) {
                JSONObject request = new JSONObject();
                request.put("op", "recover");
                request.put("journalPath", journal.getPath());
                JSONObject result = runEngineOnce(context, request, "recover");
                if (result == null || !result.optBoolean("ok", false)) {
                    String message = "previous restore rollback failed";
                    if (result != null) {
                        JSONObject err = result.optJSONObject("error");
                        String detail = err != null ? err.optString("message", "") : "";
                        if (!detail.isEmpty()) message = detail;
                    }
                    return "上次存档恢复未完成，回滚失败：" + safeShort(message);
                }
                if (journal.isFile()) return "恢复日志未能清理，请重试或查看同步日志";
            }
            cleanupStaleWork(context);
            return null;
        } catch (Throwable t) {
            return "检查上次存档恢复时出错：" + safeShort(t.getMessage());
        }
    }

    // ------------------------------------------------------------ task lifecycle (called via TavernService)

    void beginPreflight(String op) {
        currentTaskId = UUID.randomUUID().toString();
        currentTaskStartedAt = System.currentTimeMillis();
        synchronized (VIEW_LOCK) {
            running = true;
            state = "preparing";
            currentOp = op == null ? "" : op;
            progress = null;
            pendingConfirm = null;
            lastResult = null;
            cancelAllowed = true;
            cancelRequested = false;
            applyPhase = false;
            revision++;
        }
    }

    void failPreflight(String op, String code, String message) {
        finishTask(errorResult(op, code, message));
    }

    void failRun(String op, String code, String message) {
        finishTask(errorResult(op, code, message));
    }

    boolean answerConfirm(String id, boolean ok) {
        if (id == null || id.isEmpty()) return false;
        synchronized (STDIN_LOCK) {
            JSONObject pending = pendingConfirm;
            if (pending == null || !id.equals(pending.optString("id", ""))) return false;
            if (!writeAnswerLocked(id, ok)) return false;
            synchronized (VIEW_LOCK) {
                if (pendingConfirm != null && id.equals(pendingConfirm.optString("id", ""))) {
                    pendingConfirm = null;
                    revision++;
                }
            }
            return true;
        }
    }

    /** User cancel: answer pending confirm as no, or terminate the engine before the apply phase. */
    boolean cancel() {
        if (!running) return false;
        cancelRequested = true;
        synchronized (STDIN_LOCK) {
            JSONObject pending = pendingConfirm;
            if (pending != null) {
                String id = pending.optString("id", "");
                if (!id.isEmpty() && writeAnswerLocked(id, false)) {
                    synchronized (VIEW_LOCK) {
                        pendingConfirm = null;
                        revision++;
                    }
                }
                return true;
            }
            if (applyPhase) {
                cancelRequested = false;
                return false;
            }
            Process p = engineProcess;
            if (p != null) {
                p.destroy();
                final Process target = p;
                Thread watchdog = new Thread(() -> {
                    try {
                        if (!target.waitFor(3, TimeUnit.SECONDS)) target.destroyForcibly();
                    } catch (InterruptedException ignored) {
                        target.destroyForcibly();
                    }
                }, "sync-cancel");
                watchdog.setDaemon(true);
                watchdog.start();
                return true;
            }
        }
        synchronized (VIEW_LOCK) {
            revision++;
        }
        return true;
    }

    void shutdown() {
        synchronized (STDIN_LOCK) {
            Process p = engineProcess;
            if (p != null) p.destroyForcibly();
            try {
                if (engineStdin != null) engineStdin.close();
            } catch (Throwable ignored) {
            }
            engineStdin = null;
        }
        synchronized (VIEW_LOCK) {
            running = false;
            state = "idle";
            pendingConfirm = null;
            cancelAllowed = false;
            applyPhase = false;
            cancelRequested = false;
            revision++;
        }
    }

    // ------------------------------------------------------------ engine task

    /**
     * Blocking task body run on TavernService's dedicated sync executor. Never throws; publishes
     * an immutable result snapshot for the Activity.
     */
    JSONObject runTask(JSONObject uiRequest) {
        String op = uiRequest.optString("op", "");
        if (!running) beginPreflight(op);
        JSONObject stateSnapshot = readStateStrict(app);
        JSONObject stateObj = stateSnapshot != null ? stateSnapshot : readState(app);
        JSONObject published = null;
        String taskId = currentTaskId == null || currentTaskId.isEmpty() ? UUID.randomUUID().toString() : currentTaskId;
        File workDir = null;
        File rollbackDir = null;
        boolean stateUpdated = false;
        boolean restoreTouchedData = false;
        JSONObject engineRequest;
        TaskInputs inputs;
        try {
            if (cancelRequested) {
                engineRequest = null;
                inputs = null;
            } else {
                if ("restore".equals(op)) {
                    workDir = new File(stagingDir, "restore-" + taskId);
                    rollbackDir = new File(rollbackRoot, taskId);
                    currentWorkDir = workDir;
                    currentRollbackDir = rollbackDir;
                }
                inputs = buildEngineRequest(uiRequest, op, stateObj, workDir, rollbackDir);
                engineRequest = inputs.request;
            }
            if (engineRequest == null) {
                published = errorResult(op, "CANCELLED", "已取消");
            } else {
                File entry = ensureEngine();
                File logFile = newLogFile(op);
                Process p = startEngineProcess(entry, logFile);
                engineProcess = p;
                synchronized (STDIN_LOCK) {
                    engineStdin = new BufferedWriter(new OutputStreamWriter(p.getOutputStream(), StandardCharsets.UTF_8));
                    engineStdin.write(engineRequest.toString());
                    engineStdin.write('\n');
                    engineStdin.flush();
                    if (cancelRequested) p.destroy();
                }
                String capturedVaultKey = null;
                JSONObject rawResult = null;
                int stdoutBytes = 0;
                java.io.BufferedReader reader = new java.io.BufferedReader(
                        new java.io.InputStreamReader(p.getInputStream(), StandardCharsets.UTF_8));
                String line;
                try {
                    while ((line = reader.readLine()) != null) {
                        stdoutBytes += line.length() + 1;
                        if (stdoutBytes > MAX_ENGINE_STDOUT_BYTES) {
                            p.destroyForcibly();
                            break;
                        }
                        JSONObject msg;
                        try {
                            msg = new JSONObject(line);
                        } catch (Exception notJson) {
                            continue;
                        }
                        String type = msg.optString("type", "");
                        if ("secret".equals(type)) {
                            if ("vaultKey".equals(msg.optString("name", ""))) {
                                capturedVaultKey = msg.optString("value", "");
                            }
                            continue;
                        }
                        if ("event".equals(type)) {
                            String ev = msg.optString("event", "");
                            if ("confirm".equals(ev)) {
                                synchronized (VIEW_LOCK) {
                                    pendingConfirm = copyJson(msg);
                                    state = "waiting.confirm";
                                    revision++;
                                }
                            } else if ("progress".equals(ev)) {
                                if ("apply".equals(msg.optString("phase", "")) && msg.optInt("done", 0) == 0) {
                                    applyPhase = true;
                                }
                                synchronized (VIEW_LOCK) {
                                    progress = copyJson(msg);
                                    state = "running";
                                    if (applyPhase) cancelAllowed = false;
                                    revision++;
                                }
                            }
                            continue;
                        }
                        if ("result".equals(type)) {
                            rawResult = msg;
                            break;
                        }
                    }
                } catch (IOException readError) {
                    // Android may close a process pipe from its reaper thread while a result is
                    // being read. Keep a result already received; otherwise fall back to ENGINE_EXITED.
                }
                synchronized (STDIN_LOCK) {
                    try {
                        if (engineStdin != null) engineStdin.close();
                    } catch (Throwable ignored) {
                    }
                    engineStdin = null;
                }
                try {
                    if (!p.waitFor(15, TimeUnit.SECONDS)) p.destroyForcibly();
                } catch (InterruptedException e) {
                    p.destroyForcibly();
                    Thread.currentThread().interrupt();
                }
                engineProcess = null;
                if (rawResult == null) {
                    rawResult = cancelRequested
                            ? errorResult(op, "CANCELLED", "已取消")
                            : errorResult(op, "ENGINE_EXITED", "同步引擎未返回结果，请重试");
                }
                published = copyJson(rawResult);
                try {
                    published.put("op", op);
                    published.put("at", System.currentTimeMillis());
                } catch (Exception ignored) {
                }
                if (published.optBoolean("ok", false)) {
                    JSONObject data = published.optJSONObject("data");
                    if (data == null) {
                        data = new JSONObject();
                        published.put("data", data);
                    }
                    boolean committed = postProcessSuccess(op, inputs, data, capturedVaultKey, stateObj, published);
                    if (!committed && ("restore".equals(op) || "upload".equals(op))) {
                        // secret save failure only affects setup/unlock; restore/upload always true
                    }
                    stateUpdated = committed;
                    if ("restore".equals(op) && "restored".equals(data.optString("status", ""))) {
                        restoreTouchedData = true;
                    }
                }
            }
        } catch (LockedException e) {
            published = errorResult(op, "SYNC_LOCKED", "请先填写访问令牌连接云端存档");
        } catch (SecretSaveException e) {
            published = errorResult(op, "SECRET_STORE_FAILED", "无法保存登录信息，请重试");
        } catch (Throwable t) {
            published = errorResult(op, "ENGINE_FAILED", safeShort(t.getMessage()));
            logSyncError(op, t);
        } finally {
            // Clean the task's staging/rollback directory unless an unresolved journal exists.
            if ("restore".equals(op) && workDir != null) {
                if (!journalFile.isFile()) {
                    deleteTree(workDir);
                    if (rollbackDir != null) deleteTree(rollbackDir);
                }
            }
            if (!journalFile.isFile() && !("restore".equals(op) && restoreTouchedData && !stateUpdated)) {
                cleanupOrphanLocalSnapshots();
            }
            cleanupTempLocalStore();
            currentWorkDir = null;
            currentRollbackDir = null;
            engineProcess = null;
        }
        if (published == null) published = errorResult(op, "ENGINE_FAILED", "同步任务失败");
        finishTask(published);
        return published;
    }

    private void finishTask(JSONObject result) {
        recordJobHistory(result, progress);
        synchronized (VIEW_LOCK) {
            running = false;
            state = "idle";
            progress = null;
            pendingConfirm = null;
            cancelAllowed = false;
            applyPhase = false;
            cancelRequested = false;
            lastResult = result;
            revision++;
        }
    }

    /** Keep one bounded, secret-free record per upload/restore task for the exported diagnostics. */
    private void recordJobHistory(JSONObject result, JSONObject lastProgress) {
        String op = result == null ? "" : result.optString("op", "");
        if (!("upload".equals(op) || "restore".equals(op))) return;
        try {
            JSONObject row = new JSONObject();
            row.put("version", 1);
            row.put("jobId", currentTaskId == null ? "" : currentTaskId);
            row.put("op", op);
            row.put("startedAt", currentTaskStartedAt);
            row.put("finishedAt", System.currentTimeMillis());
            row.put("ok", result != null && result.optBoolean("ok", false));
            JSONObject data = result == null ? null : result.optJSONObject("data");
            if (data != null) {
                if (data.has("status")) row.put("status", data.optString("status", ""));
                JSONArray warnings = data.optJSONArray("warnings");
                if (warnings != null && warnings.length() > 0) {
                    JSONArray slim = new JSONArray();
                    for (int i = 0; i < Math.min(warnings.length(), 20); i++) {
                        slim.put(safeShort(warnings.optString(i, "")));
                    }
                    row.put("warnings", slim);
                }
            }
            JSONObject err = result == null ? null : result.optJSONObject("error");
            if (err != null) {
                JSONObject slim = new JSONObject();
                slim.put("code", err.optString("code", ""));
                slim.put("message", safeShort(err.optString("message", "")));
                row.put("error", slim);
            }
            if (lastProgress != null) row.put("progress", copyJson(lastProgress));
            File jobs = new File(logsDir, "jobs.jsonl");
            appendPrivate(jobs, row.toString() + "\n");
            trimJobHistory(jobs, 30);
        } catch (Throwable ignored) {
        }
    }

    private static void trimJobHistory(File jobs, int limit) {
        try {
            List<String> lines = Files.readAllLines(jobs.toPath(), StandardCharsets.UTF_8);
            if (lines.size() <= limit) return;
            StringBuilder sb = new StringBuilder();
            for (String line : lines.subList(lines.size() - limit, lines.size())) {
                sb.append(line).append('\n');
            }
            writePrivateFile(jobs, sb.toString().getBytes(StandardCharsets.UTF_8));
        } catch (Throwable ignored) {
        }
    }

    private static final class TaskInputs {
        JSONObject request;
        String op;
        String inputServerUrl;
        String inputToken;
        JSONObject inputVault;
        boolean persistSecretsAfterSuccess;
        boolean setupOrUnlock;
    }

    private static class SecretSaveException extends Exception {
        SecretSaveException(Throwable cause) {
            super(cause);
        }
    }

    private TaskInputs buildEngineRequest(JSONObject ui, String op, JSONObject state,
                                          File workDir, File rollbackDir) throws Exception {
        TaskInputs ti = new TaskInputs();
        ti.op = op;
        JSONObject req = new JSONObject();
        req.put("op", op);
        SyncSecretStore.Secrets secrets = null;
        if ("setup".equals(op)) {
            ti.inputServerUrl = ui.optString("serverUrl", "").trim();
            if (ti.inputServerUrl.isEmpty()) throw new IllegalArgumentException("请输入云端存档服务地址");
            ti.inputToken = ui.optString("token", "");
            if (ti.inputToken.isEmpty()) throw new IllegalArgumentException("请输入云端访问令牌");
            ti.setupOrUnlock = true;
            ti.persistSecretsAfterSuccess = true;
            req.put("serverUrl", ti.inputServerUrl);
            req.put("token", ti.inputToken);
        } else if ("unlock".equals(op)) {
            ti.inputServerUrl = ui.optString("serverUrl", "").trim();
            if (ti.inputServerUrl.isEmpty()) throw new IllegalArgumentException("请输入云端存档服务地址");
            ti.inputToken = ui.optString("token", "");
            String recoveryKey = ui.optString("recoveryKey", "");
            if (ti.inputToken.isEmpty()) throw new IllegalArgumentException("请输入云端访问令牌");
            if (recoveryKey.isEmpty()) throw new IllegalArgumentException("请输入恢复密钥");
            ti.setupOrUnlock = true;
            ti.persistSecretsAfterSuccess = true;
            req.put("serverUrl", ti.inputServerUrl);
            req.put("token", ti.inputToken);
            req.put("recoveryKey", recoveryKey);
        } else {
            secrets = new SyncSecretStore(app).load();
            if (secrets == null) failLocked();
            req.put("serverUrl", secrets.serverUrl);
            req.put("token", secrets.token);
            req.put("vaultKey", secrets.vaultKey);
            if (secrets.vault != null) req.put("vault", secrets.vault);
            ti.persistSecretsAfterSuccess = false;
        }
        if ("list".equals(op)) {
            req.put("localStoreDir", localStoreDir.getPath());
            String visible = jsonString(state, "visibleLocalBackupId");
            if (visible != null) req.put("visibleLocalBackupId", visible);
        } else if ("upload".equals(op)) {
            JSONObject roots = rootsJson();
            req.put("roots", roots);
            req.put("scanRoot", dshHome.getPath());
            req.put("source", "phone_upload");
            JSONObject baseline = state.optJSONObject("baseline");
            if (baseline != null) req.put("baseline", baseline);
        } else if ("restore".equals(op)) {
            if (workDir == null || rollbackDir == null) throw new IOException("missing restore work dirs");
            String sourceKind = ui.optString("sourceKind", "");
            if (!"cloud".equals(sourceKind) && !"local".equals(sourceKind)) {
                throw new IllegalArgumentException("恢复来源无效");
            }
            req.put("roots", rootsJson());
            req.put("targetDshHome", dshHome.getPath());
            req.put("localStoreDir", localStoreDir.getPath());
            req.put("sourceKind", sourceKind);
            if ("cloud".equals(sourceKind)) {
                String snapshotId = ui.optString("snapshotId", "");
                if (snapshotId.isEmpty()) throw new IllegalArgumentException("缺少要恢复的云端存档");
                req.put("snapshotId", snapshotId);
            } else {
                String localId = ui.optString("localBackupId", "");
                if (localId.isEmpty()) throw new IllegalArgumentException("缺少要恢复的本机备份");
                req.put("localBackupId", localId);
            }
            String visible = jsonString(state, "visibleLocalBackupId");
            if (visible != null) req.put("visibleLocalBackupId", visible);
            req.put("workDir", workDir.getPath());
            req.put("journalPath", journalFile.getPath());
            req.put("rollbackDir", rollbackDir.getPath());
            req.put("downloadCacheDir", cacheDir.getPath());
        }
        ti.request = req;
        return ti;
    }

    private static void failLocked() throws SecretSaveException {
        // Signal "locked" distinctly from a keystore write failure.
        throw new LockedException();
    }

    private static final class LockedException extends SecretSaveException {
        LockedException() {
            super(new IllegalStateException("sync locked"));
        }
    }

    /**
     * Apply success side effects before publishing: persist setup/unlock secrets, update state
     * pointers/baseline for upload/restore, filter list output. Returns whether state was updated.
     */
    private boolean postProcessSuccess(String op, TaskInputs ti, JSONObject data,
                                       String capturedVaultKey, JSONObject state,
                                       JSONObject published) throws Exception {
        if ("setup".equals(op) || "unlock".equals(op)) {
            String status = data.optString("status", "");
            if ("unlock".equals(op) || "created".equals(status) || "connected".equals(status)) {
                if (capturedVaultKey == null || capturedVaultKey.isEmpty()) {
                    throw new SecretSaveException(new IOException("missing captured vault key"));
                }
                try {
                    new SyncSecretStore(app).save(ti.inputServerUrl, ti.inputToken, capturedVaultKey,
                            data.optJSONObject("vault"));
                } catch (Throwable t) {
                    throw new SecretSaveException(t);
                }
            }
            return false;
        }
        if ("list".equals(op)) {
            JSONArray local = data.optJSONArray("localBackups");
            JSONArray filtered = new JSONArray();
            String visible = jsonString(state, "visibleLocalBackupId");
            if (local != null && visible != null) {
                for (int i = 0; i < local.length(); i++) {
                    JSONObject item = local.optJSONObject(i);
                    if (item != null && visible.equals(item.optString("id", ""))) filtered.put(item);
                }
            }
            data.put("localBackups", filtered);
            data.put("visibleLocalBackupId", visible != null ? visible : JSONObject.NULL);
            JSONObject baseline = state.optJSONObject("baseline");
            data.put("baseline", baseline != null ? baseline : JSONObject.NULL);
            return false;
        }
        if ("upload".equals(op)) {
            String status = data.optString("status", "");
            String id = null;
            if ("uploaded".equals(status)) {
                JSONObject snap = data.optJSONObject("snapshot");
                if (snap != null) id = snap.optString("id", null);
            } else if ("identical".equals(status)) {
                JSONObject matched = data.optJSONObject("matched");
                if (matched != null) id = matched.optString("id", null);
            }
            if (id != null && !id.isEmpty()) {
                JSONObject baseline = new JSONObject();
                baseline.put("kind", "cloud");
                baseline.put("id", id);
                JSONObject summary = data.optJSONObject("summary");
                if (summary != null) baseline.put("summary", summary);
                JSONObject next = new JSONObject(state.toString());
                next.put("version", 1);
                next.put("baseline", baseline);
                boolean ok = writeState(next);
                if (ok) data.put("baseline", baseline);
                else data.put("stateWarning", "基准状态保存失败");
                return ok;
            }
            return false;
        }
        if ("restore".equals(op)) {
            if (!"restored".equals(data.optString("status", ""))) return false;
            String visible = data.optString("visibleLocalBackupId", "");
            String sourceKind = data.optString("sourceKind", "");
            String sourceId = data.optString("sourceId", "");
            JSONObject next = new JSONObject(state.toString());
            next.put("version", 1);
            next.put("visibleLocalBackupId", visible.isEmpty() ? JSONObject.NULL : visible);
            if (!sourceKind.isEmpty() && !sourceId.isEmpty()) {
                JSONObject baseline = new JSONObject();
                baseline.put("kind", sourceKind);
                baseline.put("id", sourceId);
                JSONObject summary = data.optJSONObject("summary");
                if (summary != null) baseline.put("summary", summary);
                next.put("baseline", baseline);
                data.put("baseline", baseline);
            }
            data.put("visibleLocalBackupId", visible);
            boolean ok = writeState(next);
            if (!ok) data.put("stateWarning", "本机备份/基准状态保存失败");
            return ok;
        }
        return false;
    }

    // ------------------------------------------------------------ engine extraction / process

    private JSONObject rootsJson() throws Exception {
        JSONObject roots = new JSONObject();
        roots.put("home", homeDir.getPath());
        roots.put("dshHome", dshHome.getPath());
        roots.put("appRoot", appRoot.getPath());
        return roots;
    }

    private static String jsonString(JSONObject object, String key) {
        if (object == null || !object.has(key) || object.isNull(key)) return null;
        String value = object.optString(key, "");
        return value.isEmpty() ? null : value;
    }

    private static String nonEmpty(String value, String fallback) {
        return value == null || value.isEmpty() ? fallback : value;
    }

    private static JSONObject errorResult(String op, String code, String message) {
        JSONObject result = new JSONObject();
        try {
            result.put("type", "result");
            result.put("ok", false);
            JSONObject err = new JSONObject();
            err.put("code", code == null ? "ERROR" : code);
            err.put("message", message == null ? "同步操作失败" : message);
            result.put("error", err);
            result.put("op", op == null ? "" : op);
            result.put("at", System.currentTimeMillis());
        } catch (Exception ignored) {
        }
        return result;
    }

    private static String safeShort(String text) {
        if (text == null || text.isEmpty()) return "同步操作失败";
        String oneLine = text.replace('\r', ' ').replace('\n', ' ').trim();
        return oneLine.length() > 160 ? oneLine.substring(0, 160) : oneLine;
    }

    private static JSONObject copyJson(JSONObject source) {
        try {
            return new JSONObject(source.toString());
        } catch (Exception e) {
            return new JSONObject();
        }
    }

    private void prepareDirs() {
        String[] dirs = {
                syncRoot.getPath(), stateDir.getPath(), stagingDir.getPath(),
                localStoreDir.getPath(), new File(syncRoot, "cache").getPath(),
                cacheDir.getPath(), logsDir.getPath(), rollbackRoot.getPath(),
                new File(syncRoot, "engine").getPath(),
        };
        for (String path : dirs) {
            File dir = new File(path);
            if (!dir.isDirectory()) dir.mkdirs();
            try {
                Os.chmod(dir.getPath(), 0700);
            } catch (Throwable ignored) {
            }
        }
    }

    private File ensureEngine() throws Exception {
        AssetManager assets = app.getAssets();
        TreeMap<String, byte[]> files = new TreeMap<>();
        collectAssets(assets, "sync-engine", files);
        if (files.isEmpty()) throw new IOException("APK 缺少同步引擎资源");
        MessageDigest digest = MessageDigest.getInstance("SHA-256");
        for (Map.Entry<String, byte[]> entry : files.entrySet()) {
            digest.update(entry.getKey().getBytes(StandardCharsets.UTF_8));
            digest.update((byte) 0);
            digest.update(entry.getValue());
        }
        String hash = toHex(digest.digest());
        File engineRoot = new File(new File(syncRoot, "engine"), hash);
        File entryFile = new File(engineRoot, "bin/dsht-sync-engine.mjs");
        if (engineValid(engineRoot, entryFile, hash, files)) return entryFile;
        File tmp = new File(new File(syncRoot, "engine"), ".tmp-" + hash + "-" + UUID.randomUUID());
        if (!tmp.mkdirs()) throw new IOException("无法创建同步引擎目录");
        try {
            try {
                Os.chmod(tmp.getPath(), 0700);
            } catch (Throwable ignored) {
            }
            for (Map.Entry<String, byte[]> entry : files.entrySet()) {
                File dst = new File(tmp, entry.getKey());
                File parent = dst.getParentFile();
                if (parent != null && !parent.isDirectory() && !parent.mkdirs()) {
                    throw new IOException("无法创建引擎目录");
                }
                if (parent != null) {
                    try {
                        Os.chmod(parent.getPath(), 0700);
                    } catch (Throwable ignored) {
                    }
                }
                try (FileOutputStream out = new FileOutputStream(dst)) {
                    out.write(entry.getValue());
                }
                try {
                    Os.chmod(dst.getPath(), 0600);
                } catch (Throwable ignored) {
                }
            }
            writePrivateFile(new File(tmp, ".ready"), hash.getBytes(StandardCharsets.UTF_8));
            deleteTree(engineRoot);
            if (!tmp.renameTo(engineRoot)) {
                // Fall back to a direct copy if rename fails on this filesystem.
                copyTree(tmp, engineRoot);
                deleteTree(tmp);
            }
        } catch (Exception t) {
            deleteTree(tmp);
            throw t;
        }
        if (!entryFile.isFile()) throw new IOException("同步引擎解包失败");
        return entryFile;
    }

    private static boolean engineValid(File engineRoot, File entryFile, String hash,
                                       TreeMap<String, byte[]> assetFiles) {
        try {
            if (!entryFile.isFile()) return false;
            File ready = new File(engineRoot, ".ready");
            if (!ready.isFile()) return false;
            String marker = new String(Files.readAllBytes(ready.toPath()), StandardCharsets.UTF_8).trim();
            if (!hash.equals(marker)) return false;
            MessageDigest md = MessageDigest.getInstance("SHA-256");
            for (Map.Entry<String, byte[]> entry : assetFiles.entrySet()) {
                File disk = new File(engineRoot, entry.getKey());
                if (!disk.isFile()) return false;
                byte[] actual = Files.readAllBytes(disk.toPath());
                if (!java.util.Arrays.equals(md.digest(actual), md.digest(entry.getValue()))) return false;
            }
            return true;
        } catch (Throwable t) {
            return false;
        }
    }

    private static void collectAssets(AssetManager assets, String assetPath,
                                      TreeMap<String, byte[]> out) throws IOException {
        String[] children = assets.list(assetPath);
        if (children == null || children.length == 0) {
            byte[] data;
            try (InputStream in = assets.open(assetPath)) {
                ByteArrayOutputStream buffer = new ByteArrayOutputStream();
                byte[] chunk = new byte[16384];
                int n;
                while ((n = in.read(chunk)) >= 0) buffer.write(chunk, 0, n);
                data = buffer.toByteArray();
            }
            String prefix = "sync-engine/";
            String rel = assetPath.startsWith(prefix) ? assetPath.substring(prefix.length()) : assetPath;
            out.put(rel, data);
            return;
        }
        for (String child : children) {
            collectAssets(assets, assetPath + "/" + child, out);
        }
    }

    private static ProcessBuilder buildProcess(Context context, File entryFile, File logFile) throws IOException {
        File files = context.getFilesDir();
        File programRoot = new File(files, "t");
        File home = new File(programRoot, "home");
        File dsh = new File(home, ".dsh-tavern");
        File tmp = new File(programRoot, "tmp");
        if (!tmp.isDirectory()) tmp.mkdirs();
        File node = new File(context.getApplicationInfo().nativeLibraryDir, "libnode.so");
        if (!node.isFile()) throw new IOException("找不到内置 Node 运行时");
        List<String> command = new ArrayList<>();
        command.add(node.getPath());
        command.add("--max-old-space-size=512");
        command.add("--use-bundled-ca");
        File preload = new File(programRoot, "usr/lib/dsh-android/preload.cjs");
        if (preload.isFile()) {
            command.add("--require");
            command.add(preload.getPath());
        }
        command.add(entryFile.getPath());
        ProcessBuilder pb = new ProcessBuilder(command);
        pb.directory(programRoot);
        Map<String, String> env = pb.environment();
        env.clear();
        env.put("HOME", home.getPath());
        env.put("TMPDIR", tmp.getPath());
        env.put("PATH", "/system/bin:/system/xbin");
        env.put("ANDROID_ROOT", "/system");
        env.put("ANDROID_DATA", "/data");
        env.put("LANG", "zh_CN.UTF-8");
        env.put("DSH_HOME", dsh.getPath());
        env.put("DSH_TAVERN_CLI_HOME", dsh.getPath());
        env.put("DSH_TAVERN_RUNTIME_HOST", "cli");
        env.put("DSHT_SYNC_WAIT_STDIN_EOF", "1");
        env.put("NODE_OPTIONS", "--use-bundled-ca");
        if (logFile != null) {
            File parent = logFile.getParentFile();
            if (parent != null && !parent.isDirectory()) parent.mkdirs();
            pb.redirectError(logFile);
        }
        return pb;
    }

    private Process startEngineProcess(File entryFile, File logFile) throws IOException {
        Process p = buildProcess(app, entryFile, logFile).start();
        try {
            Os.chmod(logFile.getPath(), 0600);
        } catch (Throwable ignored) {
        }
        return p;
    }

    private File newLogFile(String op) {
        String safeOp = op == null ? "op" : op.replaceAll("[^A-Za-z0-9_-]", "_");
        String stamp = new SimpleDateFormat("yyyyMMdd-HHmmss-SSS", Locale.ROOT).format(new Date());
        return new File(logsDir, stamp + "-" + safeOp + ".log");
    }

    private void logSyncError(String op, Throwable t) {
        try {
            File log = new File(logsDir, "java-" + new SimpleDateFormat("yyyyMMdd", Locale.ROOT).format(new Date()) + ".log");
            String line = new SimpleDateFormat("HH:mm:ss", Locale.ROOT).format(new Date())
                    + " op=" + safeShort(op) + " " + t.getClass().getSimpleName() + ": " + safeShort(t.getMessage()) + "\n";
            appendPrivate(log, line);
        } catch (Throwable ignored) {
        }
    }

    private boolean writeAnswerLocked(String id, boolean ok) {
        Writer writer = engineStdin;
        if (writer == null) return false;
        try {
            JSONObject answer = new JSONObject();
            answer.put("type", "confirm");
            answer.put("id", id);
            answer.put("ok", ok);
            writer.write(answer.toString());
            writer.write('\n');
            writer.flush();
            return true;
        } catch (Throwable t) {
            return false;
        }
    }

    // ------------------------------------------------------------ recovery / cleanup helpers

    private static JSONObject runEngineOnce(Context context, JSONObject request, String op) {
        File log = null;
        try {
            File sync = new File(context.getFilesDir(), "sync");
            File logs = new File(sync, "logs");
            if (!logs.isDirectory()) logs.mkdirs();
            log = new File(logs, new SimpleDateFormat("yyyyMMdd-HHmmss-SSS", Locale.ROOT).format(new Date())
                    + "-" + op + ".log");
            SyncRunner helper = new SyncRunner(context);
            File entry = helper.ensureEngine();
            Process p = buildProcess(context, entry, log).start();
            try (Writer w = new OutputStreamWriter(p.getOutputStream(), StandardCharsets.UTF_8)) {
                w.write(request.toString());
                w.write('\n');
                w.flush();
                java.io.BufferedReader reader = new java.io.BufferedReader(
                        new java.io.InputStreamReader(p.getInputStream(), StandardCharsets.UTF_8));
                JSONObject result = null;
                String line;
                try {
                    while ((line = reader.readLine()) != null) {
                        try {
                            JSONObject msg = new JSONObject(line);
                            if ("result".equals(msg.optString("type", ""))) {
                                result = msg;
                                break;
                            }
                        } catch (Exception ignored) {
                        }
                    }
                } catch (IOException ignored) {
                    // Keep a result already read if Android closes the pipe while the child exits.
                }
                try { w.close(); } catch (Throwable ignored) {}
                if (!p.waitFor(20, TimeUnit.SECONDS)) p.destroyForcibly();
                if (result == null) {
                    return errorResult(op, "ENGINE_EXITED", "同步引擎未返回结果");
                }
                return result;
            }
        } catch (Throwable t) {
            return errorResult(op, "ENGINE_FAILED", safeShort(t.getMessage()));
        }
    }

    private static JSONObject readStateStrict(Context context) {
        try {
            File file = new File(new File(new File(context.getFilesDir(), "sync"), "state"), "sync-state.json");
            if (!file.isFile()) return null;
            JSONObject obj = new JSONObject(new String(Files.readAllBytes(file.toPath()), StandardCharsets.UTF_8));
            if (obj.optInt("version", 0) != 1) return null;
            if (obj.has("visibleLocalBackupId") && !obj.isNull("visibleLocalBackupId")
                    && obj.optString("visibleLocalBackupId", "").isEmpty()) return null;
            return obj;
        } catch (Throwable t) {
            return null;
        }
    }

    private boolean writeState(JSONObject state) {
        try {
            JSONObject copy = copyJson(state);
            copy.put("version", 1);
            return writePrivateFile(stateFile, (copy.toString(2) + "\n").getBytes(StandardCharsets.UTF_8));
        } catch (Throwable t) {
            return false;
        }
    }

    private static void cleanupStaleWork(Context context) {
        try {
            File sync = new File(context.getFilesDir(), "sync");
            File journal = new File(new File(sync, "state"), "apply-journal.json");
            if (journal.isFile()) return;
            File staging = new File(sync, "staging");
            deleteChildren(staging);
            File rollback = new File(new File(sync, "state"), "apply-rollback");
            deleteChildren(rollback);
            File localSnapshots = new File(sync, "local-snapshots");
            JSONObject state = readStateStrict(context);
            if (localSnapshots.isDirectory() && state != null) {
                String visible = jsonString(state, "visibleLocalBackupId");
                File[] children = localSnapshots.listFiles();
                if (children != null) {
                    for (File child : children) {
                        if (visible != null && child.getName().equals(visible)) continue;
                        deleteTree(child);
                    }
                }
            } else if (localSnapshots.isDirectory()) {
                File[] children = localSnapshots.listFiles();
                if (children != null) {
                    for (File child : children) {
                        if (child.getName().startsWith(".tmp-")) deleteTree(child);
                    }
                }
            }
        } catch (Throwable ignored) {
        }
    }

    private void cleanupOrphanLocalSnapshots() {
        JSONObject strict = readStateStrict(app);
        if (strict == null) {
            cleanupTempLocalStore();
            return;
        }
        String visible = jsonString(strict, "visibleLocalBackupId");
        File[] children = localStoreDir.listFiles();
        if (children == null) return;
        for (File child : children) {
            if (child.isFile() || (visible != null && child.getName().equals(visible))) continue;
            deleteTree(child);
        }
    }

    private void cleanupTempLocalStore() {
        File[] children = localStoreDir.listFiles();
        if (children == null) return;
        for (File child : children) {
            if (child.getName().startsWith(".tmp-")) deleteTree(child);
        }
    }

    private static void deleteChildren(File dir) {
        File[] children = dir == null ? null : dir.listFiles();
        if (children == null) return;
        for (File child : children) deleteTree(child);
    }

    private static void deleteTree(File target) {
        if (target == null || !target.exists()) return;
        try {
            if (target.isFile() || Files.isSymbolicLink(target.toPath())) {
                Files.deleteIfExists(target.toPath());
                return;
            }
            Files.walkFileTree(target.toPath(), new SimpleFileVisitor<Path>() {
                @Override
                public FileVisitResult visitFile(Path file, BasicFileAttributes attrs) throws IOException {
                    Files.deleteIfExists(file);
                    return FileVisitResult.CONTINUE;
                }

                @Override
                public FileVisitResult postVisitDirectory(Path dir, IOException exc) throws IOException {
                    Files.deleteIfExists(dir);
                    return FileVisitResult.CONTINUE;
                }
            });
        } catch (Throwable ignored) {
        }
    }

    private static void copyTree(File from, File to) throws IOException {
        Files.walkFileTree(from.toPath(), new SimpleFileVisitor<Path>() {
            @Override
            public FileVisitResult preVisitDirectory(Path dir, BasicFileAttributes attrs) throws IOException {
                File dst = new File(to, from.toPath().relativize(dir).toString());
                if (!dst.isDirectory() && !dst.mkdirs()) throw new IOException("copy dir failed");
                return FileVisitResult.CONTINUE;
            }

            @Override
            public FileVisitResult visitFile(Path file, BasicFileAttributes attrs) throws IOException {
                File dst = new File(to, from.toPath().relativize(file).toString());
                Files.copy(file, dst.toPath(), StandardCopyOption.REPLACE_EXISTING);
                return FileVisitResult.CONTINUE;
            }
        });
    }

    private static boolean writePrivateFile(File file, byte[] bytes) {
        try {
            File parent = file.getParentFile();
            if (parent != null && !parent.isDirectory()) parent.mkdirs();
            if (parent != null) {
                try {
                    Os.chmod(parent.getPath(), 0700);
                } catch (Throwable ignored) {
                }
            }
            File tmp = File.createTempFile(".write-", ".tmp", parent);
            boolean moved = false;
            try {
                try (FileOutputStream out = new FileOutputStream(tmp)) {
                    out.write(bytes);
                    out.getFD().sync();
                }
                try {
                    Os.chmod(tmp.getPath(), 0600);
                } catch (Throwable ignored) {
                }
                try {
                    Files.move(tmp.toPath(), file.toPath(), StandardCopyOption.REPLACE_EXISTING,
                            StandardCopyOption.ATOMIC_MOVE);
                } catch (java.nio.file.AtomicMoveNotSupportedException e) {
                    Files.move(tmp.toPath(), file.toPath(), StandardCopyOption.REPLACE_EXISTING);
                }
                moved = true;
                try {
                    Os.chmod(file.getPath(), 0600);
                } catch (Throwable ignored) {
                }
                return true;
            } finally {
                if (!moved) tmp.delete();
            }
        } catch (Throwable t) {
            return false;
        }
    }

    private static void appendPrivate(File file, String text) {
        try {
            File parent = file.getParentFile();
            if (parent != null && !parent.isDirectory()) parent.mkdirs();
            try (FileOutputStream out = new FileOutputStream(file, true)) {
                out.write(text.getBytes(StandardCharsets.UTF_8));
            }
            try {
                Os.chmod(file.getPath(), 0600);
            } catch (Throwable ignored) {
            }
        } catch (Throwable ignored) {
        }
    }

    private static String toHex(byte[] bytes) {
        StringBuilder sb = new StringBuilder(bytes.length * 2);
        for (byte b : bytes) sb.append(String.format(Locale.ROOT, "%02x", b & 0xff));
        return sb.toString();
    }
}
