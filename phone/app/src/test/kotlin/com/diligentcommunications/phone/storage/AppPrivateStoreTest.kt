package com.diligentcommunications.phone.storage

import com.diligentcommunications.phone.wire.CaptureDoors
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File
import java.nio.file.Files
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey

class AppPrivateStoreTest {

    private fun newAes256Key(): SecretKey =
        KeyGenerator.getInstance("AES").apply { init(256) }.generateKey()

    @Test
    fun sealsTokenWithAesGcmAndNeverWritesPlaintextTokenToDisk() {
        val dir = Files.createTempDirectory("diligent-phone-store-test").toFile()
        try {
            val cipher = SecretKeyTokenCipher(newAes256Key())
            val store = AppPrivateStore(dir, cipher)
            val inventedToken = "dld_invented_test_token_00112233445566778899"
            val state = PersistedCaptureState(
                installOrigin = "https://diligent.example.test",
                deviceId = "dev_01",
                lineId = "line_01",
                pairedAtEpochMs = 1_764_777_600_000L,
                doors = CaptureDoors(texts = true, calls = true, contactsIn = true, peopleOut = false),
            )

            store.savePairing(state, inventedToken)

            val tokenFile = File(dir, AppPrivateStore.TOKEN_FILE_NAME)
            val stateFile = File(dir, AppPrivateStore.STATE_FILE_NAME)
            assertTrue(tokenFile.exists())
            assertTrue(stateFile.exists())

            val rawTokenBytes = tokenFile.readBytes().toString(Charsets.ISO_8859_1)
            val rawStateText = stateFile.readText(Charsets.UTF_8)
            assertFalse("Sealed token file must not contain plaintext token", rawTokenBytes.contains(inventedToken))
            assertFalse("State metadata JSON must not contain token", rawStateText.contains(inventedToken))

            // Simulate app restart with a fresh AppPrivateStore instance over the same directory and key.
            val reloaded = AppPrivateStore(dir, cipher).load() as LoadedPairing.Paired
            assertEquals(inventedToken, reloaded.token)
            assertEquals(state, reloaded.state)
        } finally {
            dir.deleteRecursively()
        }
    }

    @Test
    fun detectsTamperedCiphertextAndWrongKeyWithoutCrashing() {
        val dir = Files.createTempDirectory("diligent-phone-corrupt-test").toFile()
        try {
            val keyA = SecretKeyTokenCipher(newAes256Key())
            val keyB = SecretKeyTokenCipher(newAes256Key())
            val store = AppPrivateStore(dir, keyA)
            val state = PersistedCaptureState(
                installOrigin = "https://diligent.example.test",
                deviceId = "dev_02",
                lineId = "line_02",
                pairedAtEpochMs = 1_764_777_600_000L,
            )
            store.savePairing(state, "dld_invented_token_for_tamper_check")

            // Wrong key reports CorruptToken safely.
            val wrongKeyLoaded = AppPrivateStore(dir, keyB).load()
            assertTrue(wrongKeyLoaded is LoadedPairing.CorruptToken)

            // Tampered byte in sealed file fails GCM authentication tag check.
            val tokenFile = File(dir, AppPrivateStore.TOKEN_FILE_NAME)
            val bytes = tokenFile.readBytes()
            bytes[bytes.lastIndex] = (bytes[bytes.lastIndex].toInt() xor 0xFF).toByte()
            tokenFile.writeBytes(bytes)

            val tamperedLoaded = AppPrivateStore(dir, keyA).load()
            assertTrue(tamperedLoaded is LoadedPairing.CorruptToken)
        } finally {
            dir.deleteRecursively()
        }
    }

    @Test
    fun clearRemovesTokenAndStateCleanly() {
        val dir = Files.createTempDirectory("diligent-phone-clear-test").toFile()
        try {
            val cipher = SecretKeyTokenCipher(newAes256Key())
            val store = AppPrivateStore(dir, cipher)
            val state = PersistedCaptureState(
                installOrigin = "https://diligent.example.test",
                deviceId = "dev_03",
                lineId = "line_03",
                pairedAtEpochMs = 1_764_777_600_000L,
            )
            store.savePairing(state, "dld_invented_clear_token")
            store.clear()

            assertFalse(File(dir, AppPrivateStore.TOKEN_FILE_NAME).exists())
            assertFalse(File(dir, AppPrivateStore.STATE_FILE_NAME).exists())
            assertEquals(LoadedPairing.Unpaired, store.load())
        } finally {
            dir.deleteRecursively()
        }
    }
}
