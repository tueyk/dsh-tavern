package io.github.flizzywine.dshtavern.bionic;

import android.content.Context;
import android.system.Os;

import org.json.JSONObject;

import java.io.File;
import java.io.FileOutputStream;
import java.nio.charset.StandardCharsets;
import java.nio.file.AtomicMoveNotSupportedException;
import java.nio.file.Files;
import java.nio.file.StandardCopyOption;

/**
 * 云端存档的本机连接配置：明文保存 {serverUrl, token} 到 App 私有的
 * files/sync/state/local-config.json。明文口径下不使用 Android Keystore，
 * 也不保存 vaultKey（引擎需要的全零占位由调用方每次临时填入）。
 * 这份文件只用于本机免重输，不参与存档、上传、任务记录或日志。
 */
final class SyncLocalConfig {
    private static final String FILE_NAME = "local-config.json";
    private static final String LEGACY_BLOB = "local-secret.bin";

    static final class Connection {
        final String serverUrl;
        final String token;

        Connection(String serverUrl, String token) {
            this.serverUrl = serverUrl;
            this.token = token;
        }
    }

    private final File stateDir;
    private final File configFile;

    SyncLocalConfig(Context context) {
        File syncDir = new File(context.getApplicationContext().getFilesDir(), "sync");
        this.stateDir = new File(syncDir, "state");
        this.configFile = new File(stateDir, FILE_NAME);
    }

    synchronized void save(String serverUrl, String token) throws Exception {
        String url = serverUrl == null ? "" : serverUrl.trim();
        if (url.isEmpty() || token == null || token.isEmpty()) {
            throw new IllegalArgumentException("missing sync connection");
        }
        JSONObject payload = new JSONObject();
        payload.put("version", 1);
        payload.put("serverUrl", url);
        payload.put("token", token);
        writeAtomic(payload.toString().getBytes(StandardCharsets.UTF_8));
        deleteLegacyBlob();
    }

    /** Returns null when missing or malformed; callers show the connection page. */
    synchronized Connection load() {
        try {
            if (!configFile.isFile()) {
                deleteLegacyBlob();
                return null;
            }
            JSONObject payload = new JSONObject(new String(Files.readAllBytes(configFile.toPath()), StandardCharsets.UTF_8));
            if (payload.optInt("version", 0) != 1) return null;
            String serverUrl = payload.optString("serverUrl", "").trim();
            String token = payload.optString("token", "");
            if (serverUrl.isEmpty() || token.isEmpty()) return null;
            return new Connection(serverUrl, token);
        } catch (Throwable ignored) {
            return null;
        }
    }

    synchronized void clear() {
        try {
            Files.deleteIfExists(configFile.toPath());
        } catch (Throwable ignored) {
        }
        deleteLegacyBlob();
    }

    /** 升级前留下的 Keystore 包裹缓存不再使用，首次读取或保存明文配置时顺手清掉。 */
    private void deleteLegacyBlob() {
        try {
            Files.deleteIfExists(new File(stateDir, LEGACY_BLOB).toPath());
        } catch (Throwable ignored) {
        }
    }

    private void writeAtomic(byte[] bytes) throws Exception {
        if (!stateDir.isDirectory() && !stateDir.mkdirs()) throw new java.io.IOException("cannot create sync state dir");
        try {
            Os.chmod(stateDir.getPath(), 0700);
        } catch (Throwable ignored) {
        }
        File tmp = File.createTempFile(".local-config-", ".tmp", stateDir);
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
                Files.move(tmp.toPath(), configFile.toPath(), StandardCopyOption.REPLACE_EXISTING, StandardCopyOption.ATOMIC_MOVE);
            } catch (AtomicMoveNotSupportedException e) {
                Files.move(tmp.toPath(), configFile.toPath(), StandardCopyOption.REPLACE_EXISTING);
            }
            moved = true;
            try {
                Os.chmod(configFile.getPath(), 0600);
            } catch (Throwable ignored) {
            }
        } finally {
            if (!moved) tmp.delete();
        }
    }
}
