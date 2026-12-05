package com.diligentcommunications.phone.storage

import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import java.security.GeneralSecurityException
import java.security.KeyStore
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

interface TokenCipher {
    fun seal(plaintext: ByteArray): ByteArray
    fun unseal(sealed: ByteArray): ByteArray
}

class TokenSealingException(message: String, cause: Throwable? = null) :
    GeneralSecurityException(message, cause)

/**
 * Framed AES-256-GCM encryption: [version=1][ivLength][iv][ciphertext+128-bit-tag].
 * Shared between AndroidKeyStore production sealing and JVM unit tests.
 */
object AesGcmFraming {
    private const val TRANSFORMATION = "AES/GCM/NoPadding"
    private const val FORMAT_VERSION: Byte = 1
    private const val GCM_TAG_BITS = 128
    private const val MIN_IV_BYTES = 12
    private const val MAX_IV_BYTES = 16
    private val AAD = "diligent-phone-token-v1".toByteArray(Charsets.UTF_8)

    fun encrypt(key: SecretKey, plaintext: ByteArray): ByteArray {
        return try {
            val cipher = Cipher.getInstance(TRANSFORMATION)
            cipher.init(Cipher.ENCRYPT_MODE, key)
            cipher.updateAAD(AAD)
            val iv = cipher.iv
            if (iv == null || iv.size !in MIN_IV_BYTES..MAX_IV_BYTES) {
                throw TokenSealingException("Unexpected GCM IV length.")
            }
            val ciphertext = cipher.doFinal(plaintext)
            ByteArray(2 + iv.size + ciphertext.size).apply {
                this[0] = FORMAT_VERSION
                this[1] = iv.size.toByte()
                System.arraycopy(iv, 0, this, 2, iv.size)
                System.arraycopy(ciphertext, 0, this, 2 + iv.size, ciphertext.size)
            }
        } catch (e: TokenSealingException) {
            throw e
        } catch (e: Exception) {
            throw TokenSealingException("Failed to seal device token.", e)
        }
    }

    fun decrypt(key: SecretKey, sealed: ByteArray): ByteArray {
        if (sealed.size < 2 + MIN_IV_BYTES + (GCM_TAG_BITS / 8)) {
            throw TokenSealingException("Sealed token data is truncated.")
        }
        if (sealed[0] != FORMAT_VERSION) {
            throw TokenSealingException("Unsupported sealed token version.")
        }
        val ivLength = sealed[1].toInt() and 0xFF
        if (ivLength !in MIN_IV_BYTES..MAX_IV_BYTES || sealed.size <= 2 + ivLength) {
            throw TokenSealingException("Invalid sealed token header.")
        }
        return try {
            val iv = sealed.copyOfRange(2, 2 + ivLength)
            val ciphertext = sealed.copyOfRange(2 + ivLength, sealed.size)
            val cipher = Cipher.getInstance(TRANSFORMATION)
            cipher.init(Cipher.DECRYPT_MODE, key, GCMParameterSpec(GCM_TAG_BITS, iv))
            cipher.updateAAD(AAD)
            cipher.doFinal(ciphertext)
        } catch (e: Exception) {
            throw TokenSealingException("Failed to unseal device token.", e)
        }
    }
}

class SecretKeyTokenCipher(private val key: SecretKey) : TokenCipher {
    override fun seal(plaintext: ByteArray): ByteArray = AesGcmFraming.encrypt(key, plaintext)
    override fun unseal(sealed: ByteArray): ByteArray = AesGcmFraming.decrypt(key, sealed)
}

/**
 * Production cipher backed by AndroidKeyStore AES-256-GCM.
 */
class AndroidKeyStoreTokenCipher(
    private val keyAlias: String = DEFAULT_KEY_ALIAS,
) : TokenCipher {

    override fun seal(plaintext: ByteArray): ByteArray =
        AesGcmFraming.encrypt(getOrCreateKey(), plaintext)

    override fun unseal(sealed: ByteArray): ByteArray {
        val key = loadExistingKey()
            ?: throw TokenSealingException("Device keystore key is unavailable.")
        return AesGcmFraming.decrypt(key, sealed)
    }

    private fun loadExistingKey(): SecretKey? {
        return try {
            val keyStore = KeyStore.getInstance(ANDROID_KEYSTORE).apply { load(null) }
            keyStore.getKey(keyAlias, null) as? SecretKey
        } catch (e: Exception) {
            throw TokenSealingException("Could not open AndroidKeyStore.", e)
        }
    }

    private fun getOrCreateKey(): SecretKey {
        loadExistingKey()?.let { return it }
        return try {
            val generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, ANDROID_KEYSTORE)
            val spec = KeyGenParameterSpec.Builder(
                keyAlias,
                KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT,
            )
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                .setKeySize(256)
                .setRandomizedEncryptionRequired(true)
                .build()
            generator.init(spec)
            generator.generateKey()
        } catch (e: Exception) {
            throw TokenSealingException("Could not create AndroidKeyStore sealing key.", e)
        }
    }

    companion object {
        private const val ANDROID_KEYSTORE = "AndroidKeyStore"
        private const val DEFAULT_KEY_ALIAS = "diligent_capture_device_token_v1"
    }
}
