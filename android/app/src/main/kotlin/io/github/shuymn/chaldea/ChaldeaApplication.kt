package io.github.shuymn.chaldea

import android.app.Application
import io.github.shuymn.chaldea.pairing.CredentialStore
import io.github.shuymn.chaldea.pairing.KeystoreKey
import io.github.shuymn.chaldea.pairing.SealedCredentialStore
import java.io.File
import java.util.concurrent.Executor
import java.util.concurrent.Executors
import okhttp3.OkHttpClient

open class ChaldeaApplication : Application() {
    open val credentials: CredentialStore by lazy {
        SealedCredentialStore(File(noBackupFilesDir, "pairing"), KeystoreKey("pairing"))
    }
    open val client: OkHttpClient by lazy(::OkHttpClient)
    open val background: Executor by lazy(Executors::newSingleThreadExecutor)
}
