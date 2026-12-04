#include "functions/backend/Backend_Agent.h"
#include "functions/backend/Backend_Agent_Internal.h"
#include "Prog_Config.h"
#include <array>
#include <cstdio>
#include <nvs.h>
#include <esp_err.h>

using namespace BackendAgentInternal;

namespace BackendAgentInternal
{
    constexpr char BACKEND_PREFS_NAMESPACE[] = "backend";
    constexpr char BACKEND_PREFS_PARTITION[] = "agent_state";
    Preferences &backendPrefs()
    {
        static Preferences store;
        return store;
    }
    bool &useDedicatedBackendPrefs()
    {
        static bool enabled = false;
        return enabled;
    }

    String restoreWorkflowProgress(const String &saved)
    {
        DynamicJsonDocument progress(PROGRESS_DOCUMENT_SIZE);
        if (deserializeJson(progress, saved) != DeserializationError::Ok)
            return "{}";
        if (const String phase = progress["phase"] | String(); phase == "ready_for_review" || phase == "completed" || phase == "failed" ||
            phase == "stopped" || phase == "reference_check_completed" ||
            phase == "reference_check_failed" || phase == "reprojected")
            return saved;
        return "{}";
    }

    bool enforceBaseAccuracy(JsonObject base)
    {
        const bool survey = base["base_setup_method"] == "SURVEY_IN";
        const bool fixed = base["base_setup_method"] == "FIXED_LLA" || base["base_setup_method"] == "AUTO_CORS";
        bool changed = false;
        if ((survey || !base["survey_in_accuracy"].isUnbound()) && base["survey_in_accuracy"] != GnssCmdBuilder::BASE_ACCURACY_METERS)
        {
            base["survey_in_accuracy"] = GnssCmdBuilder::BASE_ACCURACY_METERS;
            changed = true;
        }
        if ((fixed || !base["accuracy"].isUnbound()) && base["accuracy"] != GnssCmdBuilder::BASE_ACCURACY_METERS)
        {
            base["accuracy"] = GnssCmdBuilder::BASE_ACCURACY_METERS;
            changed = true;
        }
        if (JsonObject coords = base["coords"].as<JsonObject>(); !coords.isNull() && (fixed || !coords["accuracy"].isUnbound()) && coords["accuracy"] != GnssCmdBuilder::BASE_ACCURACY_METERS)
        {
            coords["accuracy"] = GnssCmdBuilder::BASE_ACCURACY_METERS;
            changed = true;
        }
        return changed;
    }

    const char *backendPreferencesPartition()
    {
        return useDedicatedBackendPrefs() ? BACKEND_PREFS_PARTITION : "nvs";
    }

    Preferences &backendPreferences()
    {
        return useDedicatedBackendPrefs() ? backendPrefs() : appPrefs();
    }

    bool beginBackendPreferences(bool readOnly)
    {
        return useDedicatedBackendPrefs()
                   ? backendPrefs().begin(BACKEND_PREFS_NAMESPACE, readOnly, BACKEND_PREFS_PARTITION)
                   : appPrefs().begin("myPrefs", readOnly);
    }

    bool migrateBackendPreferences()
    {
        if (!backendPrefs().begin(BACKEND_PREFS_NAMESPACE, false, BACKEND_PREFS_PARTITION))
        {
            return false;
        }
        const auto alreadyMigrated = backendPrefs().isKey("MIGRATED");
        backendPrefs().end();
        if (alreadyMigrated)
            return true;

        if (!appPrefs().begin("myPrefs", true))
            return false;
        if (!backendPrefs().begin(BACKEND_PREFS_NAMESPACE, false, BACKEND_PREFS_PARTITION))
        {
            appPrefs().end();
            return false;
        }

        auto copyString = [](const char *key)
        {
            if (!appPrefs().isKey(key))
                return true;
            const auto value = appPrefs().getString(key);
            return backendPrefs().putString(key, value) == value.length();
        };
        auto copyBool = [](const char *key)
        {
            if (!appPrefs().isKey(key))
                return true;
            return backendPrefs().putBool(key, appPrefs().getBool(key)) == 1;
        };

        auto migrated = true;
        migrated &= copyString("DEVICE_SERIAL");
        migrated &= copyString("DEVICE_NAME");
        migrated &= copyString("SENSOR_TYPE");
        migrated &= copyBool("PROVISIONED");
        migrated &= copyBool("REMOTE_LOCK");
        if (appPrefs().isKey("LOCK_SERVERS"))
        {
            migrated &= backendPrefs().putUChar("LOCK_SERVERS", appPrefs().getUChar("LOCK_SERVERS")) == 1;
        }
        migrated &= copyString("BASE_JSON");
        migrated &= copyString("SERVICE_JSON");
        migrated &= copyString("LICENSE_KEY");
        migrated &= copyString("CMD_RESULT");
        migrated &= copyString("PROGRESS_JSON");
        migrated &= copyString("SURVEY_RESULT");
        if (migrated)
            migrated = backendPrefs().putBool("MIGRATED", true) == 1;
        appPrefs().end();
        backendPrefs().end();
        Serial.printf("[BACKEND][NVS] Migrasi state sang agent_state: %s.\n",
                      migrated ? "THANH CONG" : "THAT BAI");
        return migrated;
    }

    String readPreference(const char *key, const String &fallback)
    {
        appPrefs().begin("myPrefs", true);
        const auto value = appPrefs().isKey(key) ? appPrefs().getString(key) : fallback;
        appPrefs().end();
        return value;
    }

} // namespace BackendAgentInternal

void BackendAgentStorage::loadPreferences()
{
    useDedicatedBackendPrefs() = migrateBackendPreferences();
    if (!beginBackendPreferences(true))
    {
        useDedicatedBackendPrefs() = false;
        appPrefs().begin("myPrefs", true);
        Serial.println("[BACKEND][NVS] Khong mo duoc agent_state; dung NVS cu.");
    }
    Preferences &statePrefs = backendPreferences();

    owner_->serialNumber_ = statePrefs.getString("DEVICE_SERIAL", String());
    auto serialNeedsSave = false;
    if (owner_->serialNumber_.isEmpty())
    {
        uint64_t mac = 0;
#if !defined(NATIVE_BUILD)
        mac = ESP.getEfuseMac();
#endif
        std::array<char, 24> generated = {};
        snprintf(generated.data(), generated.size(), "esp_%012llX",
                 mac & 0xFFFFFFFFFFFFULL);
        owner_->serialNumber_ = String(generated.data());
        serialNeedsSave = true;
    }
    else if (owner_->serialNumber_.startsWith("LP_"))
    {
        // Replace the legacy LP_ prefix while preserving the device identifier suffix.
        owner_->serialNumber_ = String("esp_") + owner_->serialNumber_.substring(3);
        serialNeedsSave = true;
    }

    owner_->deviceName_ = statePrefs.getString("DEVICE_NAME", "ESP32-GNSS");
    owner_->sensorType_ = statePrefs.getString("SENSOR_TYPE", "UNKNOWN");
    owner_->provisioned_ = statePrefs.getBool("PROVISIONED", false);
    owner_->stationLock_.restore(statePrefs.getBool("REMOTE_LOCK", false),
                         statePrefs.getUChar("LOCK_SERVERS", 0));
    owner_->baseConfig_ = statePrefs.getString("BASE_JSON", "{}");
    DynamicJsonDocument storedBase(CONFIG_DOCUMENT_SIZE);
    bool baseAccuracyChanged = false;
    if (deserializeJson(storedBase, owner_->baseConfig_) == DeserializationError::Ok && storedBase.is<JsonObject>())
    {
        baseAccuracyChanged = enforceBaseAccuracy(storedBase.as<JsonObject>());
        if (baseAccuracyChanged && !storedBase.overflowed())
        {
            owner_->baseConfig_.clear();
            serializeJson(storedBase, owner_->baseConfig_);
        }
        else if (storedBase.overflowed())
            baseAccuracyChanged = false;
    }
    owner_->serviceConfig_ = statePrefs.getString("SERVICE_JSON", "{}");
    owner_->licenseToken_ = statePrefs.getString("LICENSE_KEY", "");
    owner_->lastCommandResult_ = statePrefs.getString("CMD_RESULT", "{}");
    owner_->autoBaseProgress_ = restoreWorkflowProgress(statePrefs.getString("PROGRESS_JSON", "{}"));
    owner_->surveyInResult_ = statePrefs.isKey("SURVEY_RESULT") ? statePrefs.getString("SURVEY_RESULT") : "{}";
    statePrefs.end();
    if (baseAccuracyChanged)
    {
        const bool opened = beginBackendPreferences(false);
        const bool saved = opened && backendPreferences().putString("BASE_JSON", owner_->baseConfig_) == owner_->baseConfig_.length();
        if (opened)
            backendPreferences().end();
        if (!saved)
            Serial.println("[BACKEND][NVS] Could not save Base accuracy.");
    }
    appPrefs().begin("myPrefs", true);
    const auto bootCounter = static_cast<uint32_t>(appPrefs().getInt("RSTRT_COUNT", 0));
    appPrefs().end();
    if (serialNeedsSave)
    {
        const auto opened = beginBackendPreferences(false);
        const auto saved = opened && backendPreferences().putString("DEVICE_SERIAL", owner_->serialNumber_) == owner_->serialNumber_.length();
        if (opened)
            backendPreferences().end();
        Serial.printf("[BACKEND] Serial %s: %s\n", owner_->serialNumber_.c_str(), saved ? "da luu NVS" : "LOI luu NVS");
    }
    owner_->licenseValid_ = licenseMatchesSerial(owner_->serialNumber_, owner_->licenseToken_);
    Serial.printf("[BACKEND] Device Serial: %s\n", owner_->serialNumber_.c_str());
    Serial.printf("[BACKEND][LICENSE] NVS: %s; kiem tra: %s\n",
                  owner_->licenseToken_.isEmpty() ? "chua co key" : "da co key",
                  owner_->licenseValid_ ? "HOP LE" : "KHONG HOP LE");

    std::array<char, 40> bootId = {};
    snprintf(bootId.data(), bootId.size(), "%s-%08lx", owner_->serialNumber_.c_str(),
             static_cast<unsigned long>(bootCounter));
    owner_->statusBootId_ = String(bootId.data());
    owner_->agentState_ = owner_->normalAgentState();
}

void BackendAgentStorage::ensureDefaultServiceConfig()
{
    DynamicJsonDocument parsed(CONFIG_DOCUMENT_SIZE);
    const auto parseError = deserializeJson(parsed, owner_->serviceConfig_);
    if (parseError == DeserializationError::NoMemory)
    {
        Serial.println("[BACKEND][NVS] SERVICE_JSON exceeds memory capacity; keeping saved configuration.");
        return;
    }
    if (parseError == DeserializationError::Ok && parsed.is<JsonObject>() && parsed.as<JsonObjectConst>().size() > 0)
    {
        return;
    }

    appPrefs().begin("myPrefs", true);
    const auto host = appPrefs().getString("NTRIP_SERVER", String(NTRIP_CASTER_ADDRESS));
    const uint16_t port = appPrefs().getUShort("NTRIP_PORT", NTRIP_CASTER_PORT);
    auto mountpoint = appPrefs().getString("NTRIP_MPT", String(NTRIP_MOUNTPOINT));
    const auto password = appPrefs().getString("NT_AUTH_BS", String(NTRIP_AUTH_BASE_STATION));
    appPrefs().end();
    while (mountpoint.startsWith("/"))
        mountpoint.remove(0, 1);

    DynamicJsonDocument defaults(CONFIG_DOCUMENT_SIZE);
    JsonObject service = defaults.to<JsonObject>();
    service["stream_on_demand"] = false;
    service["stream_active"] = true;
    service["server1_enabled"] = !host.isEmpty();
    service["server1_stream_on_demand"] = false;
    service["server1_stream_active"] = true;
    service["ntrip_version1"] = 1;
    service["serverhost1"] = host;
    service["port1"] = port;
    service["username1"] = "source";
    service["password1"] = password;
    service["mountpoint1"] = mountpoint;
    service["server2_enabled"] = false;
    service["server2_stream_on_demand"] = false;
    service["server2_stream_active"] = false;
    owner_->serviceConfig_.clear();
    serializeJson(defaults, owner_->serviceConfig_);
    Serial.printf("[BACKEND][NVS] Default SERVICE_JSON (%u bytes): %s.\n",
                  owner_->serviceConfig_.length(),
                  owner_->saveStatePreferences() ? "da luu" : "LOI luu");
}

bool BackendAgentStorage::saveStatePreferences() const
{
    if (owner_->serialNumber_.isEmpty())
    {
        Serial.println("[BACKEND][NVS] Refusing to save state before agent identity is loaded.");
        return false;
    }
    // Persist the state snapshot with native NVS calls and one commit.
    nvs_handle_t handle;
    if (const esp_err_t opened = useDedicatedBackendPrefs()
                                 ? nvs_open_from_partition(BACKEND_PREFS_PARTITION, BACKEND_PREFS_NAMESPACE, NVS_READWRITE, &handle)
                                 : nvs_open("myPrefs", NVS_READWRITE, &handle); opened != ESP_OK)
    {
        Serial.printf("[BACKEND][NVS] Open failed: %s (0x%x)\n", esp_err_to_name(opened), opened);
        return false;
    }
    auto saved = true;
    const auto check = [&](const char *key, esp_err_t error)
    {
        if (error != ESP_OK)
        {
            Serial.printf("[BACKEND][NVS] Write %s failed: %s (0x%x)\n", key, esp_err_to_name(error), error);
            saved = false;
        }
    };
    check("DEVICE_SERIAL", nvs_set_str(handle, "DEVICE_SERIAL", owner_->serialNumber_.c_str()));
    check("DEVICE_NAME", nvs_set_str(handle, "DEVICE_NAME", owner_->deviceName_.c_str()));
    check("SENSOR_TYPE", nvs_set_str(handle, "SENSOR_TYPE", owner_->sensorType_.c_str()));
    check("PROVISIONED", nvs_set_u8(handle, "PROVISIONED", owner_->provisioned_));
    check("REMOTE_LOCK", nvs_set_u8(handle, "REMOTE_LOCK", owner_->stationLock_.all));
    check("LOCK_SERVERS", nvs_set_u8(handle, "LOCK_SERVERS", owner_->stationLock_.servers));
    check("BASE_JSON", nvs_set_str(handle, "BASE_JSON", owner_->baseConfig_.c_str()));
    check("SERVICE_JSON", nvs_set_str(handle, "SERVICE_JSON", owner_->serviceConfig_.c_str()));
    check("LICENSE_KEY", nvs_set_str(handle, "LICENSE_KEY", owner_->licenseToken_.c_str()));
    check("CMD_RESULT", nvs_set_str(handle, "CMD_RESULT", owner_->lastCommandResult_.c_str()));
    check("PROGRESS_JSON", nvs_set_str(handle, "PROGRESS_JSON", owner_->autoBaseProgress_.c_str()));
    check("SURVEY_RESULT", nvs_set_str(handle, "SURVEY_RESULT", owner_->surveyInResult_.c_str()));
    check("commit", nvs_commit(handle));
    nvs_close(handle);
    return saved;
}
