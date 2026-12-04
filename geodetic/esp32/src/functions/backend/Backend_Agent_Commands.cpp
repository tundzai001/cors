#include "functions/backend/Backend_Agent.h"
#include "functions/backend/Backend_Agent_Internal.h"
#include "functions/backend/Storage_Status.h"
#include "helper.h"
#include "Prog_Config.h"
#include "functions/ntrip/ntrip_base.h"
#include "functions/ntrip/ntrip_rover.h"
#include "functions/ntrip/RTCM_Receiver.h"
#include <array>
#include <cmath>
#include <cstdio>
#include <cstdlib>
#include <cstring>

#include "functions/mqtt/MQTT_Manager.h"
#include "functions/gnss/Unicore_Log.h"
#include "functions/gnss/Unicore_Readback.h"

using namespace BackendAgentInternal;


namespace
{

    String normalizedStreamValue(String value, bool stripLeadingSlash)
    {
        value.trim();
        if (stripLeadingSlash)
        {
            while (value.startsWith("/"))
                value.remove(0, 1);
        }
        value.toLowerCase();
        return value;
    }

    int streamServerId(JsonObjectConst payload)
    {
        auto serverId = payload["server_id"] | 0;
        if (serverId != 1 && serverId != 2)
            serverId = payload["server_idx"] | 0;
        if (serverId != 1 && serverId != 2)
            serverId = payload["server"] | 0;
        return serverId;
    }

    void setStreamServerState(JsonObject service, uint8_t id, bool active,
                              const String &mountpoint)
    {
        const auto prefix = String("server") + String(id);
        if (const auto onDemand = jsonBool(
                service, prefix + "_stream_on_demand",
                jsonBool(service, "stream_on_demand", false)); !active && !onDemand)
            return;
        const String activeKey = prefix + "_stream_active";
        service[activeKey] = active;
        if (active && !mountpoint.isEmpty())
        {
            service["active_mountpoint"] = mountpoint;
            return;
        }
        if (!active)
        {
            const auto configured = jsonString(service, String("mountpoint") + String(id));
            const auto current = jsonString(service, "active_mountpoint");
            if (mountpoint.isEmpty() || mountpoint.equalsIgnoreCase(configured) || current.equalsIgnoreCase(configured))
            {
                service.remove("active_mountpoint");
            }
        }
    }

    bool serverMatchesAddress(JsonObjectConst service, uint8_t id, const String &address)
    {
        const auto prefix = String("server") + String(id);
        auto configured = jsonString(service, prefix + "_host",
                                     jsonString(service, String("serverhost") + String(id)));
        configured = normalizedStreamValue(configured, false);
        return !configured.isEmpty() && (address.indexOf(configured) >= 0 || configured.indexOf(address) >= 0);
    }

    bool serverMatchesMountpoint(JsonObjectConst service, uint8_t id,
                                 const String &mountpoint)
    {
        auto configured = normalizedStreamValue(
            jsonString(service, String("mountpoint") + String(id)), true);
        return !configured.isEmpty() && configured == mountpoint;
    }

    bool applyTargetedStreamState(JsonObject service, int serverId, bool active,
                                  const String &address, const String &mountpoint)
    {
        if (serverId == 1 || serverId == 2)
        {
            setStreamServerState(service, static_cast<uint8_t>(serverId), active, mountpoint);
            return true;
        }
        if (!address.isEmpty())
        {
            auto targeted = false;
            for (uint8_t id = 1; id <= 2; ++id)
            {
                if (!serverMatchesAddress(service, id, address))
                    continue;
                setStreamServerState(service, id, active, mountpoint);
                targeted = true;
            }
            return targeted;
        }
        if (!mountpoint.isEmpty())
        {
            auto targeted = false;
            for (uint8_t id = 1; id <= 2; ++id)
            {
                if (!serverMatchesMountpoint(service, id, mountpoint))
                    continue;
                setStreamServerState(service, id, active, mountpoint);
                targeted = true;
            }
            return targeted;
        }
        if (active)
            return false;
        for (uint8_t id = 1; id <= 2; ++id)
            setStreamServerState(service, id, active, mountpoint);
        return true;
    }

    void applyGlobalStreamState(JsonObject service, bool active, const String &mountpoint)
    {
        service["stream_active"] = active;
        if (!mountpoint.isEmpty() && active)
            service["active_mountpoint"] = mountpoint;
        if (!active)
            service.remove("active_mountpoint");
    }

}

void BackendAgentCommands::recordCommandResult(const String &command, const String &source,
                                       const String &status, const String &detail,
                                       const String &commandId)
{
    DynamicJsonDocument doc(1024);
    doc["command"] = command;
    doc["source"] = source;
    doc["status"] = status;
    doc["detail"] = detail.substring(0, 300);
    doc["command_id"] = commandId;
    doc["timestamp"] = epochString().toInt();
    owner_->lastCommandResult_.clear();
    serializeJson(doc, owner_->lastCommandResult_);
    const bool readOnly = command == "VERIFY_GNSS_CONFIG";
    const bool saved = readOnly || owner_->saveStatePreferences();
    const char *saveResult = saved ? "OK" : "LOI";
    if (readOnly) saveResult = "SKIPPED (read-only)";
    Serial.printf("[BACKEND][CMD] %s id=%s source=%s status=%s; NVS=%s\n",
                  command.c_str(), commandId.c_str(), source.c_str(), status.c_str(), saveResult);
}

void BackendAgentCommands::publishConfigState(const char *kind) const
{
    if (!owner_->mqttConnected())
        return;
    DynamicJsonDocument doc(CONFIG_DOCUMENT_SIZE + 1024);
    doc["serial"] = owner_->serialNumber_;
    doc["timestamp"] = epochString().toInt();
    doc["type"] = kind;
    if (const String &config = strcmp(kind, "base_config_state") == 0 ? owner_->baseConfig_ : owner_->serviceConfig_;
        !copyJsonObject(doc, "config", config) || doc.overflowed())
    {
        Serial.printf("[BACKEND][ERROR] Cannot publish %s: invalid configuration or insufficient memory\n", kind);
        return;
    }
    String output;
    serializeJson(doc, output);
    const auto topic = String("pi/devices/") + owner_->serialNumber_ + "/" + kind;
    mqttClient().publish(topic.c_str(), output.c_str(), true);
}

bool BackendAgentCommands::applyServiceStreamCommand(JsonObject payload, String &error)
{
    DynamicJsonDocument serviceDoc(CONFIG_DOCUMENT_SIZE);
    const auto parseError = deserializeJson(serviceDoc, owner_->serviceConfig_);
    if (parseError == DeserializationError::NoMemory)
    {
        error = "service configuration exceeds memory capacity";
        return false;
    }
    if (parseError != DeserializationError::Ok || !serviceDoc.is<JsonObject>())
    {
        serviceDoc.to<JsonObject>();
    }
    JsonObject service = serviceDoc.as<JsonObject>();
    const auto active = payload["active"] | false;
    auto mountpoint = normalizedStreamValue(payload["mountpoint"] | String(), true);
    auto address = payload["address"] | String();
    if (address.isEmpty())
        address = payload["caster_host"] | String();
    if (address.isEmpty())
        address = payload["ip"] | String();
    if (address.isEmpty())
        address = payload["host"] | String();
    address = normalizedStreamValue(address, false);
    if (const auto serverId = streamServerId(payload);
        !applyTargetedStreamState(service, serverId, active, address, mountpoint))
        applyGlobalStreamState(service, active, mountpoint);
    service["stream_active"] = BackendAgent::effectiveStreamActive(service, 1, false) || BackendAgent::effectiveStreamActive(service, 2, false);
    if (serviceDoc.overflowed())
    {
        error = "service configuration exceeds memory capacity";
        return false;
    }
    const String previousServiceConfig = owner_->serviceConfig_;
    owner_->serviceConfig_.clear();
    serializeJson(serviceDoc, owner_->serviceConfig_);
    if (!owner_->saveStatePreferences())
    {
        owner_->serviceConfig_ = previousServiceConfig;
        error = "cannot save service configuration";
        return false;
    }
    return true;
}

bool BackendAgentCommands::applyLockCommand(JsonObjectConst payload, String &error)
{
    if (payload["locked_servers"].isUnbound())
    {
        owner_->requestWorkflowStop();
        owner_->stationLock_.all = true;
        owner_->stationLock_.servers = 0;
        return true;
    }

    const JsonArrayConst ids = payload["locked_servers"].as<JsonArrayConst>();
    if (ids.isNull())
    {
        error = "payload.locked_servers must contain only server IDs 1 or 2";
        return false;
    }

    std::array<int, 2> serverIds{};
    size_t count = 0;
    std::array<bool, 2> seen{};
    for (JsonVariantConst id : ids)
    {
        if (!id.is<int>() || id.as<int>() < 1 || id.as<int>() > 2)
        {
            error = "payload.locked_servers must contain only server IDs 1 or 2";
            return false;
        }
        const auto serverId = id.as<int>();
        if (!seen[serverId - 1])
        {
            serverIds[count++] = serverId;
            seen[serverId - 1] = true;
        }
    }
    if (!owner_->stationLock_.setScoped(serverIds.data(), count))
    {
        error = "payload.locked_servers must contain only server IDs 1 or 2";
        return false;
    }
    return true;
}

static bool validateRawCommands(JsonArray commands, String &error)
{
    if (commands.isNull() || commands.size() == 0)
    {
        error = "missing payload.commands_b64";
        return false;
    }
    if (commands.size() > 200)
    {
        error = "too many raw commands";
        return false;
    }
    std::array<uint8_t, 3072> decoded{};
    for (JsonVariant item : commands)
    {
        const auto encoded = item.as<String>();
        if (encoded.isEmpty() || encoded.length() > 4096)
        {
            error = "invalid raw command item";
            return false;
        }
        if (decodeBase64(encoded, decoded.data(), decoded.size()) == 0)
        {
            error = "raw command is not valid base64";
            return false;
        }
    }
    return true;
}

bool BackendAgentCommands::executeRawCommands(JsonArray commands, String &error, const String &sensorType)
{
    std::array<uint8_t, 3072> decoded{};
    for (JsonVariant item : commands)
    {
        const auto encoded = item.as<String>();
        auto length = decodeBase64(encoded, decoded.data(), decoded.size());
        if (uint32_t delayMs = 0; delayMarker(decoded.data(), length, delayMs))
        {
            delay(delayMs);
            continue;
        }
        if (sensorType == "Unicorecomm")
            length = routeUnicoreOutput(decoded.data(), length, GNSS_UNICORE_PORT);
        else if (sensorType == "Ublox" || (sensorType.isEmpty() && owner_->sensorType_ == "Ublox"))
            GnssCmdBuilder::routeUbloxOutput(decoded.data(), length);
        if (const auto unicore = sensorType == "Unicorecomm" || (sensorType.isEmpty() && owner_->sensorType_ == "Unicorecomm"); unicore)
        {
            if (!owner_->writeUnicoreCommand(decoded.data(), length, error))
                return false;
            continue;
        }
        if (rtcmBufferMutex() && xSemaphoreTake(rtcmBufferMutex(), pdMS_TO_TICKS(MUTEX_TIMEOUT_MS)) == pdTRUE)
        {
            const auto written = Serial1.write(decoded.data(), length);
            Serial1.flush();
            xSemaphoreGive(rtcmBufferMutex());
            if (written != length)
            {
                error = "GNSS serial write incomplete";
                return false;
            }
        }
        else
        {
            error = "GNSS serial is busy";
            return false;
        }
        delay(50);
    }
    return true;
}

void BackendAgentCommands::handleCommand(const String &source, const String &message)
{
    Serial.printf("[BACKEND][RX] Nhan goi lenh qua %s (%u bytes).\n",
                  source.c_str(), message.length());
    DynamicJsonDocument doc(COMMAND_DOCUMENT_SIZE);
    if (deserializeJson(doc, message) != DeserializationError::Ok || !doc.is<JsonObject>())
    {
        owner_->recordCommandResult("UNKNOWN", source, "rejected", "command envelope must be an object", "");
        owner_->publishStatus(true);
        return;
    }

    const auto command = doc["command"] | String();
    const JsonObject payload = doc["payload"].as<JsonObject>();
    auto commandId = doc["command_id"] | String();
    if (commandId.isEmpty() && !payload.isNull())
        commandId = payload["command_id"] | String();
    if (commandId.isEmpty())
        commandId = String("esp32-") + String(millis());
    Serial.printf("[BACKEND][CMD] Nhan command=%s id=%s qua %s.\n",
                  command.c_str(), commandId.c_str(), source.c_str());
    if (command.isEmpty())
    {
        owner_->recordCommandResult("UNKNOWN", source, "rejected", "missing command", commandId);
        owner_->publishStatus(true);
        return;
    }

    if (const auto allowed = command == "LOCK_DEVICE" || command == "UNLOCK_DEVICE" || command == "PROVISION_DEVICE" || command == "DEPLOY_LICENSE" || command == "TRIGGER_AUTO_BASE" || command == "TRIGGER_BASE_REFERENCE_CHECK" || command == "STOP_AUTO_BASE" || command == "APPLY_VN2000_PROVINCE" || command == "EXECUTE_RAW_COMMANDS" || command == "DEPLOY_SERVICE_CONFIG" || command == "SET_RTCM_STREAM_ACTIVE" || command == "DELETE_DEVICE" || command == "CHECK_BASE_STATUS" || command == "VERIFY_GNSS_CONFIG" || command == "CHECK_STORAGE_STATUS" || command == "CLEAR_NVS_DATA" || command == "REBOOT_DEVICE";
        !allowed)
    {
        owner_->recordCommandResult(command, source, "rejected", "unsupported command", commandId);
        owner_->publishStatus(true);
        return;
    }
    if (owner_->stationLock_.all && command != "LOCK_DEVICE" && command != "UNLOCK_DEVICE")
    {
        owner_->recordCommandResult(command, source, "rejected", "device is locked", commandId);
        owner_->publishStatus(true);
        return;
    }
    if (!owner_->licenseValid_ && command != "LOCK_DEVICE" && command != "UNLOCK_DEVICE" && command != "PROVISION_DEVICE" && command != "DEPLOY_LICENSE")
    {
        owner_->recordCommandResult(command, source, "rejected", "license is missing or invalid", commandId);
        owner_->publishStatus(true);
        return;
    }

    owner_->recordCommandResult(command, source, "running", "", commandId);
    owner_->executeCommand(source, command, commandId, doc, payload);
}

bool BackendAgentCommands::executeLicenseCommand(JsonObject payload, String &error,
                                         String &detail, bool &restartAfterCommand)
{
    const auto license = payload["license_key"] | String();
    if (license.isEmpty())
    {
        Serial.println("[BACKEND][LICENSE] Lenh DEPLOY_LICENSE khong co license_key.");
        error = "missing payload.license_key";
        return false;
    }
    if (!licenseMatchesSerial(owner_->serialNumber_, license))
    {
        error = "invalid device token or legacy license";
        return false;
    }
    Serial.println("[BACKEND][LICENSE] Da nhan license_key (khong in noi dung key).");
    const auto previousToken = owner_->licenseToken_;
    const auto previousValid = owner_->licenseValid_;
    owner_->licenseToken_ = license;
    owner_->licenseValid_ = true;
    const auto saved = owner_->saveStatePreferences();
    Serial.printf("[BACKEND][LICENSE] Kiem tra: %s; luu NVS: %s.\n",
                  owner_->licenseValid_ ? "HOP LE" : "KHONG HOP LE",
                  saved ? "THANH CONG" : "THAT BAI");
    if (!saved)
    {
        owner_->licenseToken_ = previousToken;
        owner_->licenseValid_ = previousValid;
        error = "cannot persist device token";
        return false;
    }
    detail = "license deployed; rebooting";
    restartAfterCommand = true;
    owner_->setAgentState("rebooting");
    owner_->refreshWebsocket();
    return true;
}

bool BackendAgentCommands::executeServiceConfigCommand(JsonObject payload, String &error,
                                               String &detail)
{
    if (payload.isNull() || payload.size() == 0)
    {
        error = "missing service config payload";
        return false;
    }
    DynamicJsonDocument serviceDoc(CONFIG_DOCUMENT_SIZE);
    const auto parseError = deserializeJson(serviceDoc, owner_->serviceConfig_);
    if (parseError == DeserializationError::NoMemory)
    {
        error = "service configuration exceeds memory capacity";
        return false;
    }
    if (parseError != DeserializationError::Ok || !serviceDoc.is<JsonObject>())
    {
        serviceDoc.clear();
        serviceDoc.to<JsonObject>();
    }
    JsonObject service = serviceDoc.as<JsonObject>();
    for (JsonPair entry : payload)
        service[entry.key()] = entry.value();
    const JsonArrayConst removedServers = payload["removed_servers"].as<JsonArrayConst>();
    for (JsonVariantConst removed : removedServers)
    {
        if (!removed.is<int>() || removed.as<int>() <= 2)
            continue;
        const auto suffix = String(removed.as<int>());
        const std::array<String, 9> keys = {{"server" + suffix + "_enabled", "server" + suffix + "_stream_on_demand",
                                             "server" + suffix + "_stream_active", "serverhost" + suffix,
                                             "port" + suffix, "mountpoint" + suffix, "username" + suffix,
                                             "password" + suffix, "ntrip_version" + suffix}};
        for (const String &key : keys)
            service.remove(key.c_str());
    }
    service.remove("removed_servers");
    const auto onDemand = jsonBool(service, "stream_on_demand", false);
    if (!onDemand)
        service["stream_active"] = true;
    else if (service["stream_active"].isNull())
        service["stream_active"] = false;
    const auto globalActive = jsonBool(service, "stream_active", false);
    for (uint8_t id = 1; id <= 2; ++id)
    {
        const auto prefix = String("server") + String(id);
        const auto &onDemandKey = prefix + "_stream_on_demand";
        const auto &activeKey = prefix + "_stream_active";
        const auto serverOnDemand = jsonBool(service, onDemandKey, onDemand);
        service[onDemandKey] = serverOnDemand;
        if (!serverOnDemand)
            service[activeKey] = true;
        else if (service[activeKey].isNull())
            service[activeKey] = globalActive;
    }
    if (serviceDoc.overflowed())
    {
        error = "service configuration exceeds memory capacity";
        return false;
    }
    String updatedServiceConfig;
    serializeJson(serviceDoc, updatedServiceConfig);
    if (updatedServiceConfig != owner_->serviceConfig_)
    {
        if (owner_->workflowActive())
        {
            error = "cannot change service config during an active base workflow";
            return false;
        }
        const String previousServiceConfig = owner_->serviceConfig_;
        owner_->serviceConfig_ = updatedServiceConfig;
        if (!owner_->saveStatePreferences())
        {
            owner_->serviceConfig_ = previousServiceConfig;
            error = "cannot save service configuration";
            return false;
        }
        detail = "service config deployed";
        setupNTRIP();
        connectNTRIP();
    }
    else
    {
        detail = "service config unchanged; connections preserved";
    }
    owner_->publishConfigState("service_config_state");
    return true;
}

bool BackendAgentCommands::executeRawCommand(JsonDocument &doc, JsonObject payload,
                                     String &error, String &detail)
{
    JsonArray commands = payload["commands_b64"].as<JsonArray>();
    const JsonObject originalConfig = doc["original_config"].as<JsonObject>();
    const auto configuringBase = String(originalConfig["mode"] | "") == "BASE";
    const auto sensorType = originalConfig["sensor_type"] | owner_->sensorType_;
    const auto chip = GnssCmdBuilder::sensorTypeFromString(sensorType);
    const bool fixedBase = configuringBase && originalConfig["params"]["base_setup_method"] == "FIXED_LLA";
    StartupPosition expected;
    String updatedConfig;
    if (!owner_->prepareRawBaseConfig(originalConfig, chip, fixedBase, expected, updatedConfig, error))
    {
        detail = error;
        return false;
    }
    if (!validateRawCommands(commands, error))
    {
        detail = error;
        return false;
    }
    if (owner_->workflowActive())
    {
        owner_->requestWorkflowStop();
        const uint32_t stopWaitMs = millis();
        while (owner_->workflowActive() && static_cast<uint32_t>(millis() - stopWaitMs) < 1500UL)
            vTaskDelay(pdMS_TO_TICKS(50));
    }
    if (owner_->workflowActive())
    {
        error = "cannot stop active base workflow";
        detail = error;
        return false;
    }
    if (configuringBase && sensorType != "Ublox" && sensorType != "Unicorecomm")
    {
        error = "unsupported GNSS sensor_type";
        detail = error;
        return false;
    }
    if (!owner_->executeRawCommands(commands, error, configuringBase ? sensorType : String()))
    {
        detail = error;
        return false;
    }
    detail = "raw commands executed";
    if (configuringBase)
    {
        owner_->sensorType_ = sensorType;
        if (fixedBase && (!owner_->refreshReceiverReadback(error) || !owner_->verifyStartupReadback(chip, true, expected, error)))
        {
            owner_->baseStartupState_ = "error";
            owner_->baseStartupError_ = error;
            owner_->baseStartupAttempted_ = true;
            owner_->markStatusDirty();
            detail = error;
            return false;
        }
        owner_->baseStartupState_ = "configured";
        owner_->baseStartupError_ = "";
        owner_->baseStartupAttempted_ = true;
        owner_->autoBaseProgress_.clear();
        owner_->lastReceiverPollMs_ = 0;
        owner_->setAgentState(owner_->normalAgentState());
    }
    if (!updatedConfig.isEmpty())
    {
        const String previousConfig = owner_->baseConfig_;
        owner_->baseConfig_ = updatedConfig;
        if (!owner_->saveStatePreferences())
        {
            owner_->baseConfig_ = previousConfig;
            error = "receiver configured, but Base configuration could not be saved";
            detail = error;
            if (configuringBase)
            {
                owner_->baseStartupState_ = "error";
                owner_->baseStartupError_ = error;
                owner_->markStatusDirty();
            }
            return false;
        }
        owner_->publishConfigState("base_config_state");
    }
    return true;
}

bool BackendAgentCommands::prepareRawBaseConfig(JsonObject originalConfig, GnssCmdBuilder::GnssSensorType chip,
                                        bool fixedBase, StartupPosition &expected,
                                        String &updatedConfig, String &error)
{
    if (originalConfig.isNull() || originalConfig["params"].isUnbound())
        return true;
    if (!originalConfig["params"].is<JsonObject>())
    {
        error = "Base configuration must be an object";
        return false;
    }
    DynamicJsonDocument baseDoc(CONFIG_DOCUMENT_SIZE);
    baseDoc.set(originalConfig["params"]);
    JsonObject base = baseDoc.as<JsonObject>();
    if (!originalConfig["mode"].isUnbound())
        base["mode"] = originalConfig["mode"];
    enforceBaseAccuracy(base);
    if (baseDoc.overflowed())
    {
        error = "Base configuration exceeds memory capacity";
        return false;
    }
    if (fixedBase)
    {
        GnssCmdBuilder::CommandList unused;
        if (chip == GnssCmdBuilder::GnssSensorType::Invalid ||
            !owner_->buildStartupCommands(baseDoc.as<JsonObjectConst>(), chip, true, unused, expected, error))
        {
            if (error.isEmpty()) error = "unsupported GNSS sensor_type";
            return false;
        }
    }
    serializeJson(baseDoc, updatedConfig);
    return true;
}

bool BackendAgentCommands::saveNearestAutoBaseConfig(JsonObject payload, bool pending, String &error)
{
    DynamicJsonDocument saved(CONFIG_DOCUMENT_SIZE);
    if (deserializeJson(saved, owner_->baseConfig_) != DeserializationError::Ok || !saved.is<JsonObject>())
        saved.to<JsonObject>();
    JsonObject base = saved.as<JsonObject>();
    for (JsonPairConst item : payload["auto_base_config"].as<JsonObjectConst>())
        base[item.key()] = item.value();
    base["base_setup_method"] = "AUTO_CORS";
    base["auto_cors_source_mode"] = "nearest";
    base["mode"] = "BASE";
    base.remove("auto_base_previous_config");
    if (pending)
    {
        base.remove("auto_base_started_boot_id");
        base.remove("auto_base_started_request_id");
    }
    else if (payload["startup_auto"] == true && !String(payload["startup_boot_id"] | "").isEmpty())
    {
        base["auto_base_started_boot_id"] = payload["startup_boot_id"];
        base["auto_base_started_request_id"] = payload["startup_request_id"] | String();
    }
    enforceBaseAccuracy(base);
    if (saved.overflowed())
    {
        error = "nearest CORS configuration exceeds memory capacity";
        return false;
    }
    owner_->baseConfig_.clear();
    serializeJson(saved, owner_->baseConfig_);
    if (!owner_->saveStatePreferences())
    {
        error = pending ? "cannot save nearest CORS request" : "cannot save nearest CORS startup mode";
        return false;
    }
    return true;
}

namespace
{
    bool hasAutoBaseConnection(JsonObjectConst payload)
    {
        const auto port = payload["port"] | 0;
        return !String(payload["ip"] | String()).isEmpty() && !String(payload["user"] | String()).isEmpty()
            && !String(payload["password"] | String()).isEmpty() && !String(payload["mountpoint"] | String()).isEmpty()
            && port >= 1 && port <= 65535;
    }
}

bool BackendAgentCommands::executeAutoBaseCommand(JsonObject payload, String &error,
                                          String &detail)
{
    const auto sensorType = payload["sensor_type"] | owner_->sensorType_;
    if (payload["source_mode"] == "nearest" && payload["startup_auto"] == true)
    {
        payload["ip"] = AUTO_BASE_CASTER_HOST;
        payload["port"] = AUTO_BASE_CASTER_PORT;
        payload["user"] = AUTO_BASE_CASTER_USER;
        payload["password"] = AUTO_BASE_CASTER_PASSWORD;
        payload["mountpoint"] = AUTO_BASE_CASTER_MOUNTPOINT;
    }
    const bool hasConnection = hasAutoBaseConnection(payload);
    if (owner_->workflowActive())
    {
        error = "another base workflow is already running";
        return false;
    }
    if (sensorType != "Ublox" && sensorType != "Unicorecomm")
    {
        error = "select Ublox or Unicorecomm in CORS before starting auto base";
        return false;
    }
    const String sourceMode = payload["source_mode"] | String("manual");
    if (sourceMode != "manual" && sourceMode != "nearest")
    {
        error = "unsupported CORS source mode";
        return false;
    }
    if ((payload["auto_apply"] | false) && sourceMode != "nearest")
    {
        error = "automatic apply is only supported for nearest CORS mode";
        return false;
    }
    if (!hasConnection && sourceMode == "nearest" && (payload["auto_apply"] | false))
    {
        owner_->sensorType_ = sensorType;
        if (!owner_->saveNearestAutoBaseConfig(payload, true, error)) return false;
        // Command callbacks already hold tcpStreamMutex in the MQTT task.
        stopNtrip();
        stopNtripRover();
        if (!owner_->applyRoverMode())
        {
            error = "cannot switch GNSS receiver to Rover mode";
            owner_->restartConfiguredNtrip(true);
            return false;
        }
        owner_->publishConfigState("base_config_state");
        owner_->baseStartupState_ = "awaiting_auto_base";
        owner_->baseStartupError_.clear();
        owner_->setAgentState("auto_setup_rover");
        owner_->setWorkflowProgress("awaiting_source", 0, 4);
        owner_->markStatusDirty();
        detail = "Rover mode active; local AutoNearest is pending";
        return true;
    }
    if (!hasConnection)
    {
        error = "missing or invalid CORS connection fields";
        return false;
    }
    owner_->sensorType_ = sensorType;
    if (sourceMode == "nearest")
    {
        if (!owner_->saveNearestAutoBaseConfig(payload, false, error)) return false;
        owner_->publishConfigState("base_config_state");
    }
    String workflowPayload;
    serializeJson(payload, workflowPayload);
    DynamicJsonDocument progress(CONFIG_DOCUMENT_SIZE);
    progress["ntrip_host"] = payload["ip"];
    progress["ntrip_port"] = payload["port"];
    progress["mountpoint"] = payload["mountpoint"];
    if (!String(payload["source_name"] | "").isEmpty())
        progress["source_name"] = payload["source_name"];
    if (!String(payload["source_serial"] | "").isEmpty())
        progress["source_serial"] = payload["source_serial"];
    if (!payload["source_distance_m"].isNull())
        progress["source_distance_m"] = payload["source_distance_m"];
    progress["note"] = (payload["auto_apply"] | false)
        ? "Collect RTK Fixed LLH and apply Base coordinates after quality checks."
        : "Collect RTK Fixed LLH; results wait for review.";
    String progressJson;
    serializeJson(progress, progressJson);
    const String previousState = owner_->agentState_;
    const String previousProgress = owner_->autoBaseProgress_;
    const String previousStartupState = owner_->baseStartupState_;
    const String previousStartupError = owner_->baseStartupError_;
    owner_->setAgentState("auto_setup_queued");
    owner_->setWorkflowProgress("queued", 0, 4, progressJson);
    if (sourceMode == "nearest")
    {
        owner_->baseStartupState_ = "auto_base_running";
        owner_->baseStartupError_.clear();
        owner_->markStatusDirty();
    }
    if (!owner_->startWorkflow("auto_base", workflowPayload))
    {
        owner_->setAgentState(previousState);
        owner_->autoBaseProgress_ = previousProgress;
        owner_->baseStartupState_ = previousStartupState;
        owner_->baseStartupError_ = previousStartupError;
        owner_->markStatusDirty();
        error = "cannot start auto base workflow";
        return false;
    }
    detail = "auto base workflow queued";
    return true;
}

bool BackendAgentCommands::executeReferenceCheckCommand(JsonObject payload, String &error,
                                                String &detail)
{
    const JsonObject reference = payload["reference_coords"].as<JsonObject>();
    const auto requestedPort = payload["port"] | 0;
    const auto validReference = !reference.isNull() && !reference["lat"].isNull() && !reference["lon"].isNull() && !reference["alt"].isNull();
    const auto hasConnection = !String(payload["ip"] | String()).isEmpty() && !String(payload["user"] | String()).isEmpty() && !String(payload["password"] | String()).isEmpty() && !String(payload["mountpoint"] | String()).isEmpty() && requestedPort >= 1 && requestedPort <= 65535;
    if (owner_->workflowActive())
    {
        error = "another base workflow is already running";
        return false;
    }
    if (!validReference || !hasConnection)
    {
        error = "missing or invalid reference/CORS configuration";
        return false;
    }
    String workflowPayload;
    serializeJson(payload, workflowPayload);
    const String previousState = owner_->agentState_;
    const String previousProgress = owner_->autoBaseProgress_;
    owner_->setAgentState("reference_check_queued");
    owner_->setWorkflowProgress("reference_check_queued", 0, 4);
    if (!owner_->startWorkflow("reference_check", workflowPayload))
    {
        owner_->setAgentState(previousState);
        owner_->autoBaseProgress_ = previousProgress;
        owner_->markStatusDirty();
        error = "cannot start reference check workflow";
        return false;
    }
    detail = "base reference check queued";
    return true;
}

bool BackendAgentCommands::executeProvinceCommand([[maybe_unused]] JsonObject payload, String &error,
                                          [[maybe_unused]] String &detail) const
{
    error = "Review Auto Base results and apply Fixed LLA; province overrides no longer write the receiver";
    return false;
}

bool BackendAgentCommands::executeBasicCommand(const String &command, JsonObject payload,
                                       String &error, String &detail)
{
    if (command == "LOCK_DEVICE")
    {
        if (!owner_->applyLockCommand(payload, error))
            return false;
        owner_->setAgentState(owner_->normalAgentState());
        detail = "device lock updated";
        return true;
    }
    if (command == "UNLOCK_DEVICE")
    {
        owner_->stationLock_.restore(false, 0);
        if (owner_->baseStartupState_ == "locked")
            owner_->baseStartupAttempted_ = false;
        owner_->setAgentState(owner_->normalAgentState());
        detail = "device unlocked";
        return true;
    }
    if (command != "PROVISION_DEVICE")
        return false;
    const auto name = payload["name"] | String();
    if (name.isEmpty())
    {
        error = "missing payload.name";
        return false;
    }
    owner_->deviceName_ = name;
    owner_->provisioned_ = true;
    if (!owner_->workflowActive())
    {
        setupNTRIP();
        connectNTRIP();
    }
    detail = "device provisioned";
    return true;
}

bool BackendAgentCommands::executeStreamCommand(JsonObject payload, String &error,
                                        String &detail)
{
    if (payload["active"].isUnbound())
    {
        error = "missing payload.active";
        return false;
    }
    if (owner_->workflowActive())
    {
        error = "cannot change streams during an active base workflow";
        return false;
    }
    if (!owner_->applyServiceStreamCommand(payload, error))
        return false;
    setupNTRIP();
    connectNTRIP();
    detail = (payload["active"] | false) ? "stream activated" : "stream set to standby";
    return true;
}

bool BackendAgentCommands::executeBaseStatusCommand(String &error, String &detail)
{
    if (owner_->sensorType_ != "Unicorecomm" && owner_->sensorType_ != "Ublox")
    {
        error = "GNSS serial is busy";
        return false;
    }
    if (!owner_->refreshReceiverReadback(error))
        return false;
    detail = "receiver mode and position read back";
    return true;
}

bool BackendAgentCommands::executeStopWorkflowCommand(String &error, String &detail)
{
    if (owner_->workflowActive())
    {
        owner_->requestWorkflowStop();
        owner_->setWorkflowProgress("stopping", 0, 4);
        detail = "base workflow stop requested";
        return true;
    }
    if (owner_->baseStartupState_ == "awaiting_auto_base")
    {
        DynamicJsonDocument saved(CONFIG_DOCUMENT_SIZE);
        if (deserializeJson(saved, owner_->baseConfig_) != DeserializationError::Ok || !saved.is<JsonObject>())
        {
            error = "cannot read previous Base configuration";
            return false;
        }
        JsonObjectConst base = saved.as<JsonObjectConst>();
        const JsonObjectConst previous = base["auto_base_previous_config"].as<JsonObjectConst>();
        if (!previous.isNull())
            base = previous;
        JsonObjectConst coords = base["coords"].as<JsonObjectConst>();
        if (coords.isNull())
            coords = base;
        if (const bool hasSavedBase = base["base_setup_method"] == "SURVEY_IN"
                || (!coords["lat"].isNull() && !coords["lon"].isNull() && !coords["alt"].isNull()); hasSavedBase)
        {
            if (!owner_->restoreWorkflowBase(base) || !owner_->restartConfiguredNtrip(true))
            {
                error = "could not restore saved Base after stopping nearest-source wait";
                return false;
            }
        }
        else
        {
            owner_->baseStartupState_ = "awaiting_configuration";
            owner_->baseStartupError_.clear();
            owner_->markStatusDirty();
        }
        if (!previous.isNull())
        {
            const String pendingConfig = owner_->baseConfig_;
            owner_->baseConfig_.clear();
            serializeJson(previous, owner_->baseConfig_);
            if (!owner_->saveStatePreferences())
            {
                owner_->baseConfig_ = pendingConfig;
                error = "cannot save previous Base configuration after stopping AutoNearest";
                return false;
            }
            owner_->publishConfigState("base_config_state");
        }
    }
    owner_->setWorkflowProgress("stopped", 0, 4);
    owner_->setAgentState(owner_->normalAgentState());
    detail = "auto base stopped";
    return true;
}

bool BackendAgentCommands::executeVerifyGnssCommand(JsonObject payload, const String &commandId,
                                            String &error, String &detail)
{
    owner_->nvsInventory_.clear();
    if (owner_->workflowActive() || (owner_->sensorType_ != "Unicorecomm" && owner_->sensorType_ != "Ublox"))
    {
        error = "Verification requires an idle supported GNSS receiver";
        return false;
    }
    const bool success = owner_->sensorType_ == "Ublox" ? owner_->verifyGnssConfig(payload, commandId, error)
                                                 : owner_->verifyUnicoreConfig(payload, commandId, error);
    if (success)
        detail = "GNSS readback completed; inspect verification result";
    return success;
}

bool BackendAgentCommands::executeStorageStatus(JsonObject payload, const String &commandId, String &error)
{
    if (payload["inspect"] != true)
        return true;
    if (!payload["offset"].is<uint32_t>() || payload["offset"].as<uint32_t>() > 8192)
    {
        error = "NVS offset must be an integer from 0 to 8192";
        return false;
    }
    owner_->gnssVerification_.clear();
    owner_->nvsInventory_.clear();
    const bool success = readNvsInventory(payload["offset"].as<uint32_t>(), commandId, owner_->nvsInventory_, error);
    owner_->nvsInventoryMs_ = millis();
    return success;
}

bool BackendAgentCommands::executeNvsCleanup(JsonObject payload, String &error, String &detail)
{
    owner_->nvsInventory_.clear();
    const String group = payload["group"] | "";
    const String confirmation = payload["confirm"] | "";
    if (owner_->workflowActive() || (owner_->surveyInMonitoring_ && !owner_->surveyInReadbackReady_))
    {
        error = "Cannot clean storage during an active GNSS workflow or survey";
        return false;
    }
    if (confirmation != group || (group != "unused_wifi" && group != "auto_base_history"))
    {
        error = "Select and confirm a supported cleanup group";
        return false;
    }
    if (group == "unused_wifi")
    {
        const bool success = clearUnusedWifi(error);
        detail = "obsolete Wi-Fi portal data cleared; active network preserved";
        return success;
    }
    bool success = beginBackendPreferences(false);
    if (success)
    {
        Preferences &store = backendPreferences();
        success = !store.isKey("PROGRESS_JSON") || store.remove("PROGRESS_JSON");
        store.end();
    }
    if (success)
        owner_->autoBaseProgress_ = "{}";
    else
        error = "Cannot clear Auto Base history";
    detail = "saved Auto Base history cleared; base configuration and Survey-In result preserved";
    return success;
}

void BackendAgentCommands::finishCommand(const String &source, const String &command,
                                 const String &commandId, bool success,
                                 const String &error, const String &detail,
                                 bool restartAfterCommand)
{
    const bool workflowState = command == "TRIGGER_AUTO_BASE" || command == "TRIGGER_BASE_REFERENCE_CHECK"
        || (command == "STOP_AUTO_BASE" && owner_->workflowActive());
    if (const bool normalCompletion = command != "REBOOT_DEVICE" && command != "DELETE_DEVICE"
            && command != "DEPLOY_LICENSE" && !workflowState;
        !owner_->workflowActive() && (!success || normalCompletion))
    {
        owner_->setAgentState(owner_->normalAgentState());
    }
    owner_->recordCommandResult(command, source, success ? "success" : "error",
                        success ? detail : error, commandId);
    if (command != "VERIFY_GNSS_CONFIG")
        owner_->saveStatePreferences();
    owner_->publishStatus(true);
    if (success && restartAfterCommand)
    {
        delay(500);
        shutdownTcpTransportBeforeRestart();
        ESP.restart();
    }
}

void BackendAgentCommands::executeCommand(const String &source, const String &command,
                                  const String &commandId, JsonDocument &doc,
                                  JsonObject payload)
{
    if (!owner_->workflowActive())
        owner_->setAgentState("configuring");
    String error;
    auto success = true;
    String detail;
    auto restartAfterCommand = false;

    if (command == "LOCK_DEVICE" || command == "UNLOCK_DEVICE" || command == "PROVISION_DEVICE")
    {
        success = owner_->executeBasicCommand(command, payload, error, detail);
    }
    else if (command == "DEPLOY_LICENSE")
    {
        success = owner_->executeLicenseCommand(payload, error, detail, restartAfterCommand);
    }
    else if (command == "DEPLOY_SERVICE_CONFIG")
    {
        success = owner_->executeServiceConfigCommand(payload, error, detail);
    }
    else if (command == "SET_RTCM_STREAM_ACTIVE")
    {
        success = owner_->executeStreamCommand(payload, error, detail);
    }
    else if (command == "EXECUTE_RAW_COMMANDS")
    {
        success = owner_->executeRawCommand(doc, payload, error, detail);
    }
    else if (command == "VERIFY_GNSS_CONFIG")
    {
        success = owner_->executeVerifyGnssCommand(payload, commandId, error, detail);
    }
    else if (command == "CHECK_BASE_STATUS")
    {
        success = owner_->executeBaseStatusCommand(error, detail);
    }
    else if (command == "TRIGGER_AUTO_BASE")
    {
        success = owner_->executeAutoBaseCommand(payload, error, detail);
    }
    else if (command == "TRIGGER_BASE_REFERENCE_CHECK")
    {
        success = owner_->executeReferenceCheckCommand(payload, error, detail);
    }
    else if (command == "STOP_AUTO_BASE")
    {
        success = owner_->executeStopWorkflowCommand(error, detail);
    }
    else if (command == "APPLY_VN2000_PROVINCE")
    {
        success = owner_->executeProvinceCommand(payload, error, detail);
    }
    else if (command == "CHECK_STORAGE_STATUS")
    {
        success = owner_->executeStorageStatus(payload, commandId, error);
        detail = "storage status refreshed";
    }
    else if (command == "CLEAR_NVS_DATA")
    {
        success = owner_->executeNvsCleanup(payload, error, detail);
    }
    else if (command == "REBOOT_DEVICE")
    {
        owner_->requestWorkflowStop();
        owner_->setAgentState("rebooting");
        owner_->recordCommandResult(command, source, "success", "device reboot requested", commandId);
        owner_->saveStatePreferences();
        owner_->publishStatus(true);
        delay(500);
        shutdownTcpTransportBeforeRestart();
        ESP.restart();
    }
    else if (command == "DELETE_DEVICE")
    {
        owner_->requestWorkflowStop();
        owner_->setAgentState("rebooting_for_reset");
        owner_->recordCommandResult(command, source, "success", "device reset requested", commandId);
        owner_->saveStatePreferences();
        owner_->publishStatus(true);
        delay(500);
        appPrefs().begin("myPrefs", false);
        appPrefs().clear();
        appPrefs().end();
        if (beginBackendPreferences(false))
        {
            backendPreferences().clear();
            backendPreferences().end();
        }
        shutdownTcpTransportBeforeRestart();
        ESP.restart();
    }

    owner_->finishCommand(source, command, commandId, success, error, detail, restartAfterCommand);
}
