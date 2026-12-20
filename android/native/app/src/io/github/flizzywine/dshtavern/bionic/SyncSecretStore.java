package io.github.flizzywine.dshtavern.bionic;

import android.content.Context;
import android.security.keystore.KeyGenParameterSpec;
import android.security.keystore.KeyProperties;
import android.system.Os;
import android.util.Base64;

import org.json.JSONObject;

import java.io.File;
import java.io.FileOutputStream;
import java.nio.charset.StandardCharsets;
import java.nio.file.AtomicMoveNotSupportedException;
import java.nio.file.Files;
import java.nio.file.StandardCopyOption;
import java.security.KeyStore;
import javax.crypto.Cipher;
import javax.crypto.KeyGenerator;
import javax.crypto.SecretKey;
import javax.crypto.spec.GCMParameterSpec;

/**
 * 云端存档的本机密钥存储：用 AndroidKeyStore 里不可导出的 AES-256-GCM 密钥包裹
 * {serverUrl, token, vaultKey, vault}。磁盘上只有 IV 与密文（JSON），不保存明文令牌或主密钥。
 */
final class SyncSecretStore {
    private static final String BLOB_FILE = "local-secret.bin";
    private static final String ALIAS_SUFFIX = ".sync.local.v1";
    private static final int GCM_TAG_BITS = 128;
    private static final String TRANSFORMATION = "AES/GCM/NoPadding";

    static final class Secrets {
        final String serverUrl;
        final String token;
        final String vaultKey;
        final JSONObject vault;

        Secrets(String serverUrl, String token, String vaultKey, JSONObject vault) {
            this.serverUrl = serverUrl;
            this.token = token;
            this.vaultKey = vaultKey;
            this.vault = vault;
        }
    }

    private final Context context;
    private final File stateDir;
    private final File blobFile;

    SyncSecretStore(Context context) {
        this.context = context.getApplicationContext();
        File syncDir = new File(this.context.getFilesDir(), "sync");
        this.stateDir = new File(syncDir, "state");
        this.blobFile = new File(stateDir, BLOB_FILE);
    }

    private String alias() {
        return context.getPackageName() + ALIAS_SUFFIX;
    }

    private SecretKey getOrCreateKey() throws Exception {
        KeyStore keyStore = KeyStore.getInstance("AndroidKeyStore");
        keyStore.load(null);
        if (!keyStore.containsAlias(alias())) {
            KeyGenerator generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore");
            KeyGenParameterSpec spec = new KeyGenParameterSpec.Builder(
                    alias(), KeyProperties.PURPOSE_ENCRYPT | KeyProperties.PURPOSE_DECRYPT)
                    .setKeySize(256)
                    .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                    .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                    .setRandomizedEncryptionRequired(true)
                    .build();
            generator.init(spec);
            generator.generateKey();
        }
        return (SecretKey) keyStore.getKey(alias(), null);
    }

    private SecretKey getExistingKeyOrNull() throws Exception {
        KeyStore keyStore = KeyStore.getInstance("AndroidKeyStore");
        keyStore.load(null);
        if (!keyStore.containsAlias(alias())) return null;
        return (SecretKey) keyStore.getKey(alias(), null);
    }

    private static String requireServerUrl(String serverUrl) {
        if (serverUrl == null || serverUrl.trim().isEmpty()) {
            throw new IllegalArgumentException("missing sync server URL");
        }
        return serverUrl.trim();
    }

    synchronized void save(String serverUrl, String token, String vaultKey, JSONObject vault) throws Exception {
        if (token == null || token.isEmpty() || vaultKey == null || vaultKey.isEmpty()) {
            throw new IllegalArgumentException("missing sync credentials");
        }
        JSONObject payload = new JSONObject();
        payload.put("version", 1);
        payload.put("serverUrl", requireServerUrl(serverUrl));
        payload.put("token", token);
        payload.put("vaultKey", vaultKey);
        if (vault != null) payload.put("vault", vault);
        byte[] plain = payload.toString().getBytes(StandardCharsets.UTF_8);
        Cipher cipher = Cipher.getInstance(TRANSFORMATION);
        cipher.init(Cipher.ENCRYPT_MODE, getOrCreateKey());
        byte[] ciphertext = cipher.doFinal(plain);
        JSONObject blob = new JSONObject();
        blob.put("version", 1);
        blob.put("alg", "AES-256-GCM");
        blob.put("iv", Base64.encodeToString(cipher.getIV(), Base64.NO_WRAP));
        blob.put("data", Base64.encodeToString(ciphertext, Base64.NO_WRAP));
        writeAtomic(blob.toString().getBytes(StandardCharsets.UTF_8));
    }

    /** Returns null when missing, Keystore-invalidated or undecryptable; callers show the unlock page. */
    synchronized Secrets load() {
        try {
            if (!blobFile.isFile()) return null;
            JSONObject blob = new JSONObject(new String(Files.readAllBytes(blobFile.toPath()), StandardCharsets.UTF_8));
            if (blob.optInt("version", 0) != 1) return null;
            SecretKey key = getExistingKeyOrNull();
            if (key == null) return null;
            byte[] iv = Base64.decode(blob.optString("iv", ""), Base64.NO_WRAP);
            byte[] data = Base64.decode(blob.optString("data", ""), Base64.NO_WRAP);
            if (iv.length == 0 || data.length == 0) return null;
            Cipher cipher = Cipher.getInstance(TRANSFORMATION);
            cipher.init(Cipher.DECRYPT_MODE, key, new GCMParameterSpec(GCM_TAG_BITS, iv));
            JSONObject payload = new JSONObject(new String(cipher.doFinal(data), StandardCharsets.UTF_8));
            String serverUrl = payload.optString("serverUrl", "").trim();
            String token = payload.optString("token", "");
            String vaultKey = payload.optString("vaultKey", "");
            if (serverUrl.isEmpty() || token.isEmpty() || vaultKey.isEmpty()) return null;
            JSONObject vault = payload.optJSONObject("vault");
            return new Secrets(serverUrl, token, vaultKey, vault);
        } catch (Throwable ignored) {
            return null;
        }
    }

    synchronized void clear() {
        try {
            Files.deleteIfExists(blobFile.toPath());
        } catch (Throwable ignored) {
        }
    }

    File stateDir() {
        return stateDir;
    }

    private void writeAtomic(byte[] bytes) throws Exception {
        if (!stateDir.isDirectory() && !stateDir.mkdirs()) throw new java.io.IOException("cannot create sync state dir");
        try {
            Os.chmod(stateDir.getPath(), 0700);
        } catch (Throwable ignored) {
        }
        File tmp = File.createTempFile(".local-secret-", ".tmp", stateDir);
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
                Files.move(tmp.toPath(), blobFile.toPath(), StandardCopyOption.REPLACE_EXISTING, StandardCopyOption.ATOMIC_MOVE);
            } catch (AtomicMoveNotSupportedException e) {
                Files.move(tmp.toPath(), blobFile.toPath(), StandardCopyOption.REPLACE_EXISTING);
            }
            moved = true;
            try {
                Os.chmod(blobFile.getPath(), 0600);
            } catch (Throwable ignored) {
            }
        } finally {
            if (!moved) tmp.delete();
        }
    }
}
