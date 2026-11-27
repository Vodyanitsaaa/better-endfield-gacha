plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

android {
    namespace = "io.github.betterendfieldgacha"
    compileSdk = 35

    defaultConfig {
        applicationId = "io.github.betterendfieldgacha"
        minSdk = 24
        targetSdk = 35
        versionCode = 1
        versionName = "0.1.0"
    }

    val signStoreFile = System.getenv("BEG_SIGNING_STORE_FILE")?.takeIf { it.isNotBlank() }
    val signStorePassword = System.getenv("BEG_SIGNING_STORE_PASSWORD")
    val signKeyAlias = System.getenv("BEG_SIGNING_KEY_ALIAS")
    val signKeyPassword = System.getenv("BEG_SIGNING_KEY_PASSWORD")

    signingConfigs {
        if (signStoreFile != null && signStorePassword != null && signKeyAlias != null && signKeyPassword != null) {
            create("release") {
                storeFile = file(signStoreFile)
                storePassword = signStorePassword
                keyAlias = signKeyAlias
                keyPassword = signKeyPassword
            }
        }
    }

    buildTypes {
        release {
            isMinifyEnabled = false
            isShrinkResources = false
            if (signingConfigs.findByName("release") != null) {
                signingConfig = signingConfigs.getByName("release")
            }
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    kotlinOptions {
        jvmTarget = "17"
    }
}

dependencies {
    implementation("androidx.core:core-ktx:1.13.1")
    implementation("androidx.appcompat:appcompat:1.7.0")
    implementation("androidx.activity:activity-ktx:1.9.3")
    implementation("androidx.webkit:webkit:1.12.1")
    implementation("androidx.security:security-crypto:1.1.0-alpha06")
    implementation("com.squareup.okhttp3:okhttp:4.12.0")
}
