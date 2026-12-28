package io.github.shuymn.chaldea.pairing

data class Credentials(
    val publicUrl: String,
    val deviceToken: String,
    val hostName: String,
    val access: AccessToken? = null,
) {
    override fun toString() = "Credentials($publicUrl, $hostName)"
}

data class AccessToken(val clientId: String, val clientSecret: String) {
    override fun toString() = "AccessToken($clientId)"
}

interface CredentialStore {
    fun load(): Credentials?

    fun save(credentials: Credentials)

    fun wipe()
}
