#include "functions/backend/Backend_Agent.h"
#include "functions/backend/Backend_Agent_Internal.h"
#include "functions/backend/Storage_Status.h"
#include "Prog_Config.h"
#include "functions/ntrip/ntrip_base.h"
#include "functions/ntrip/ntrip_rover.h"
#include "functions/ntrip/RTCM_Receiver.h"
#include <cmath>

#include "functions/mqtt/MQTT_Manager.h"
#include "hardware/Connection_type.h"
#include "hardware/Sim_handler.h"
#include "hardware/Wifi_handler.h"

using namespace BackendAgentInternal;

String BackendAgentStatus::buildLwtPayload() const
{
    DynamicJsonDocument doc(1024);
    doc["serial"] = owner_->serialNumber_;
    doc["status"] = "offline";
    doc["timestamp"] = epochString().toInt();
    doc["agent_timestamp"] = epochString().toInt();
    doc["status_boot_id"] = owner_->statusBootId_;
    doc["status_sequence"] = owner_->statusSequence_;
    doc["status_event"] = "lwt";
    String output;
    serializeJson(doc, output);
    return output;
}

String BackendAgentStatus::statusForPayload(bool anyStream, bool onDemand) const
{
    if (owner_->stationLock_.all)
        return "locked";
    if (const auto stableState = owner_->agentState_ == "configuring" || owner_->agentState_ == "rebooting" || owner_->agentState_ == "rebooting_for_reset" || owner_->agentState_.startsWith("auto_setup") || owner_->agentState_.startsWith("reference_check"); stableState)
        return owner_->agentState_;
    if (!owner_->licenseValid_)
        return "awaiting_license";
    if (!owner_->provisioned_)
        return "unprovisioned";
    if (onDemand && !anyStream)
        return "sleep";
    return "online";
}

void BackendAgentStatus::appendStatusFields(JsonDocument &doc, const String &status,
                                      const GnssTelemetrySnapshot &gnss, uint32_t nowMs,
                                      const String &timestamp) const
{
    doc["serial"] = owner_->serialNumber_;
    doc["name"] = owner_->deviceName_;
    doc["status"] = status;
    doc["version"] = AGENT_VERSION;
    doc["agent_token_fingerprint"] = tokenFingerprint(owner_->licenseToken_);
    doc["timestamp"] = timestamp.toInt();
    doc["agent_timestamp"] = timestamp.toInt();
    doc["status_boot_id"] = owner_->statusBootId_;
    doc["status_sequence"] = owner_->statusSequence_;
    doc["rtk_fix_status"] = gnss.fixStatus.data();
    doc["last_raw_gga"] = gnss.lastGga.data();
    doc["last_gga_fix_status"] = gnss.fixStatus.data();
    if (gnss.lastGgaMs != 0)
        doc["last_raw_gga_age"] = (nowMs - gnss.lastGgaMs) / 1000.0;
    else
        doc["last_raw_gga_age"] = nullptr;
    doc["base_mode_active"] = owner_->baseConfig_ != "{}" && owner_->baseConfig_.length() > 2;
    doc["detected_chip_type"] = owner_->sensorType_;
    doc["detected_chip_port"] = "Serial1";
    doc["detected_chip_baud"] = Serial1.baudRate();
    doc["is_provisioned"] = owner_->provisioned_;
    doc["is_locked"] = owner_->stationLock_.all;
    doc["is_synced"] = true;
    doc["is_lte"] = isGsmConnection();
    JsonObject rtcmStats = doc.createNestedObject("rtcm_stats");
    rtcmStats["frames"] = gnss.traffic.rtcmFrames;
    rtcmStats["bytes_read"] = gnss.traffic.bytesRead;
    rtcmStats["decoder"] = false;
    copyJsonObject(doc, "base_config", owner_->baseConfig_);
    copyJsonObject(doc, "service_config", owner_->serviceConfig_);
    copyJsonObject(doc, "auto_base_progress", owner_->autoBaseProgress_);
}

void BackendAgentStatus::appendAutoBaseProgress(JsonDocument &doc,
                                          const GnssTelemetrySnapshot &gnss,
                                          [[maybe_unused]] uint32_t nowMs) const
{
    JsonObject progress = doc["auto_base_progress"].as<JsonObject>();
    if (progress.isNull() || progress.size() == 0)
        return;
    if (progress["phase"] == "completed" && progress["mode"] != "survey_in"
        && !(progress["fixed_samples_only"] | false))
    {
        progress["phase"] = "unverified";
        progress["reason"] = "Ket qua cu chua duoc xac nhan RTK Fixed; can chay lai Auto Base";
    }
    progress["last_raw_gga"] = gnss.lastGga.data();
    progress["gga_fix_status"] = gnss.fixStatus.data();
    progress["gga_age_seconds"] = doc["last_raw_gga_age"];
    progress["rtcm_bytes"] = ntripRoverBytesReceived();
    progress["rtcm_pkts"] = ntripRoverPacketsReceived();
    JsonObject current = progress.createNestedObject("current_coord");
    current["lat"] = gnss.latitude;
    current["lon"] = gnss.longitude;
    current["alt"] = gnss.altitude;
}

void BackendAgentStatus::appendSystemInfo(JsonDocument &doc, uint32_t nowMs,
                                    const String &timestamp) const
{
    JsonObject system = doc.createNestedObject("system_info");
    system["auto_base_review_supported"] = true;
    system["auto_base_nearest_supported"] = true;
    system["auto_base_firmware_profile"] = true;
    system["gnss_verification_supported"] = owner_->sensorType_ == "Unicorecomm" || owner_->sensorType_ == "Ublox";
    system["gnss_verification_details_supported"] = owner_->sensorType_ == "Unicorecomm" || owner_->sensorType_ == "Ublox";
    system["gnss_verification_uart1"] = owner_->sensorType_ == "Unicorecomm" || owner_->sensorType_ == "Ublox";
    system["gnss_rf_supported"] = false;
    system["gnss_verification"] = nullptr;
    if (!owner_->gnssVerification_.isEmpty() && nowMs - owner_->gnssVerificationMs_ < 60000UL)
    {
        DynamicJsonDocument verification(VERIFICATION_DOCUMENT_SIZE);
        if (deserializeJson(verification, owner_->gnssVerification_) == DeserializationError::Ok)
        {
            system["gnss_verification"].set(verification.as<JsonObjectConst>());
            system["gnss_verification"]["age_seconds"] = (nowMs - owner_->gnssVerificationMs_) / 1000UL;
        }
    }
    owner_->appendStartupInfo(system);
    JsonObject survey = owner_->appendSurveyInfo(system, nowMs);
    owner_->appendReceiverReadback(system, survey);
    owner_->appendResourceInfo(system, timestamp);
    appendStorageStatus(system);
    if (!owner_->nvsInventory_.isEmpty())
    {
        DynamicJsonDocument inventory(3072);
        if (deserializeJson(inventory, owner_->nvsInventory_) == DeserializationError::Ok)
            system["nvs"]["inventory"].set(inventory.as<JsonObjectConst>());
    }
    JsonObject deviceLock = system.createNestedObject("device_lock");
    deviceLock["scoped"] = true;
    deviceLock["all"] = owner_->stationLock_.all;
    JsonArray lockedServers = deviceLock.createNestedArray("locked_servers");
    for (uint8_t id = 1; id <= 2; ++id)
        if (owner_->isServerLocked(id))
            lockedServers.add(id);
}

void BackendAgentStatus::appendStartupInfo(JsonObject system) const
{
    JsonObject startup = system.createNestedObject("base_startup");
    startup["state"] = owner_->baseStartupState_;
    if (!owner_->baseStartupError_.isEmpty())
        startup["error"] = owner_->baseStartupError_;
    if (owner_->surveyInResult_.length() > 2)
    {
        DynamicJsonDocument savedSurvey(1024);
        if (deserializeJson(savedSurvey, owner_->surveyInResult_) == DeserializationError::Ok)
            system["survey_in_result"].set(savedSurvey.as<JsonObjectConst>());
    }
}

JsonObject BackendAgentStatus::appendSurveyInfo(JsonObject system, uint32_t nowMs) const
{
    JsonObject survey = system.createNestedObject("survey_in_status");
    const auto readbackFresh = owner_->receiverBaseReadbackMs_ > 0 && nowMs - owner_->receiverBaseReadbackMs_ <= 45000UL && owner_->surveyInReadbackHasPosition_;
    const char *surveyState = "waiting_base";
    if (!owner_->surveyInMonitoring_)
        surveyState = "not_monitoring";
    else if (!readbackFresh)
        surveyState = "awaiting_readback";
    else if (owner_->surveyInReadbackReady_)
        surveyState = "base_ready";
    survey["state"] = surveyState;
    if (owner_->surveyInMonitoring_)
    {
        if (owner_->surveyInStartedMs_ > 0)
            survey["elapsed_since_ack_seconds"] =
                (nowMs - owner_->surveyInStartedMs_) / 1000UL;
        else
            survey["elapsed_since_ack_seconds"] = nullptr;
        survey["target_seconds"] = owner_->surveyInTargetSeconds_;
        survey["fix_status"] = owner_->surveyInReadbackReady_ ? "FIXEDPOS" : "UNVERIFIED";
        survey["source"] = owner_->sensorType_ == "Ublox" ? "NAV-SVIN" : "BESTNAV";
        survey["readback_age_seconds"] = owner_->receiverBaseReadbackMs_ > 0
                                             ? (nowMs - owner_->receiverBaseReadbackMs_) / 1000UL
                                             : UINT32_MAX;
    }
    return survey;
}

void BackendAgentStatus::appendReceiverReadback(JsonObject system, JsonObject survey) const
{
    if (owner_->receiverBaseReadback_.length() > 2)
    {
        DynamicJsonDocument readbackDoc(1024);
        if (deserializeJson(readbackDoc, owner_->receiverBaseReadback_) == DeserializationError::Ok && readbackDoc.is<JsonObject>())
        {
            JsonObject readback = system.createNestedObject("receiver_base_readback");
            readback.set(readbackDoc.as<JsonObjectConst>());
            if (owner_->surveyInMonitoring_ && owner_->sensorType_ == "Ublox" && readbackDoc["state"] == "ok")
            {
                survey["elapsed_seconds"] = readbackDoc["elapsed_seconds"];
                survey["observations"] = readbackDoc["observations"];
                survey["mean_accuracy_m"] = readbackDoc["mean_accuracy_m"];
                survey["active"] = readbackDoc["active"];
            }
            readback["age_seconds"] = owner_->receiverBaseReadbackMs_ > 0
                                           ? (millis() - owner_->receiverBaseReadbackMs_) / 1000UL
                                           : 0;
        }
    }
}

void BackendAgentStatus::appendResourceInfo(JsonObject system, const String &timestamp) const
{
    JsonObject cpu = system.createNestedObject("cpu");
    cpu["usage_percent"] = 0.0;
    cpu["frequency_mhz"] = ESP.getCpuFreqMHz();
    cpu["count"] = 2;
    JsonObject memory = system.createNestedObject("memory");
    const uint32_t heapTotal = ESP.getHeapSize();
    const uint32_t heapFree = ESP.getFreeHeap();
    const uint32_t heapUsed = heapTotal > heapFree ? heapTotal - heapFree : 0;
    memory["free_heap_bytes"] = heapFree;
    memory["total_heap_bytes"] = heapTotal;
    memory["used_bytes"] = heapUsed;
    memory["used_kb"] = heapUsed / 1024;
    memory["total_kb"] = heapTotal / 1024;
    memory["used_mb"] = static_cast<double>(heapUsed) / (1024.0 * 1024.0);
    memory["total_mb"] = static_cast<double>(heapTotal) / (1024.0 * 1024.0);
    memory["percent"] = heapTotal > 0
                            ? round((100.0 - static_cast<double>(heapFree) * 100.0 / heapTotal) * 10.0) / 10.0
                            : 0.0;
    JsonObject disk = system.createNestedObject("disk");
    const uint32_t flashTotal = ESP.getFlashChipSize();
    const uint32_t flashUsed = owner_->firmwareSize_;
    const uint32_t flashFree = flashTotal > flashUsed ? flashTotal - flashUsed : 0;
    disk["type"] = "Flash";
    disk["total_bytes"] = flashTotal;
    disk["free_bytes"] = flashFree;
    disk["used_bytes"] = flashUsed;
    disk["total_mb"] = round(static_cast<double>(flashTotal) / (1024.0 * 1024.0) * 10.0) / 10.0;
    disk["used_mb"] = round(static_cast<double>(flashUsed) / (1024.0 * 1024.0) * 10.0) / 10.0;
    disk["total_gb"] = static_cast<double>(flashTotal) / (1024.0 * 1024.0 * 1024.0);
    disk["used_gb"] = static_cast<double>(flashUsed) / (1024.0 * 1024.0 * 1024.0);
    disk["percent"] = flashTotal > 0 ? round(static_cast<double>(flashUsed) * 1000.0 / flashTotal) / 10.0 : 0.0;
    system["uptime_seconds"] = millis() / 1000UL;
    system["timestamp"] = timestamp.toInt();
    system["auth_license_bypass"] = false;
}

namespace {
void appendNmeaHealth(JsonDocument &doc, const GnssTelemetrySnapshot &gnss, uint32_t nowMs)
{
    JsonObject nmeaHealth = doc.createNestedObject("nmea_health");
    JsonObject typeCounts = nmeaHealth.createNestedObject("type_counts");
    typeCounts["GGA"] = gnss.traffic.ggaCount;
    typeCounts["GSA"] = gnss.traffic.gsaCount;
    typeCounts["GSV"] = gnss.traffic.gsvCount;
    typeCounts["GST"] = gnss.traffic.gstCount;
    nmeaHealth["gsv_snr_samples"] = gnss.snrSamples;
    if (gnss.lastGsvMs > 0 && nowMs - gnss.lastGsvMs <= 15000UL)
    {
        nmeaHealth["gsv_snr_samples"] = gnss.latestGsvSamples;
        nmeaHealth["avg_snr"] = gnss.latestAverageSnr;
        nmeaHealth["seconds_since_gsv"] = (nowMs - gnss.lastGsvMs) / 1000.0;
    }
    else if (gnss.snrSamples > 0)
        nmeaHealth["avg_snr"] = gnss.averageSnr;
    if (gnss.lastGstMs > 0 && nowMs - gnss.lastGstMs <= 15000UL)
    {
        nmeaHealth["gst_semi_major_sigma"] = gnss.gstSemiMajor;
        nmeaHealth["gst_semi_minor_sigma"] = gnss.gstSemiMinor;
        nmeaHealth["hacc"] = gnss.gstHacc;
        nmeaHealth["hacc_source"] = "gst_lat_lon_sigma";
        nmeaHealth["seconds_since_gst"] = (nowMs - gnss.lastGstMs) / 1000.0;
    }
}
} // namespace

void BackendAgentStatus::appendGnssStatus(JsonDocument &doc, const GnssTelemetrySnapshot &gnss,
                                    uint32_t nowMs) const
{
    appendNmeaHealth(doc, gnss, nowMs);
    JsonObject position = doc.createNestedObject("position");
    position["latitude"] = gnss.latitude;
    position["longitude"] = gnss.longitude;
    position["altitude"] = gnss.altitude;
    doc["rtk_fix_status"] = gnss.fixStatus.data();
    if (gnss.satellites > 0)
        doc["satellite_count"] = gnss.satellites;
    doc["hacc"] = nullptr;
    doc["gnss_quality"] = nullptr;
    doc["gnss_dop"] = nullptr;
    doc["gnss_satellites"] = nullptr;
    doc["gnss_receiver"] = nullptr;
    doc["gnss_rf"] = nullptr;
    doc["gnss_spectrum"] = nullptr;
    doc["gnss_rf_monitor"] = nullptr;
    if (owner_->sensorType_ == "Ublox" && owner_->receiverInfoMs_ && (!owner_->versionReadback_.isEmpty() || nowMs - owner_->receiverInfoMs_ <= 45000UL))
    {
        JsonObject receiver = doc.createNestedObject("gnss_receiver");
        receiver["source"] = "ubx_mon_ver";
        receiver["age_seconds"] = (nowMs - owner_->receiverInfoMs_) / 1000.0;
        if (!owner_->versionReadback_.isEmpty()) receiver["payload_b64"] = owner_->versionReadback_;
        if (!owner_->versionReadbackError_.isEmpty()) receiver["error"] = owner_->versionReadbackError_;
    }
    if (owner_->sensorType_ == "Ublox" && !owner_->satelliteReadback_.isEmpty()
        && nowMs - owner_->satelliteReadbackMs_ <= 45000UL)
    {
        JsonObject satellites = doc.createNestedObject("gnss_satellites");
        satellites["source"] = "ubx_nav_sat";
        satellites["age_seconds"] = (nowMs - owner_->satelliteReadbackMs_) / 1000.0;
        satellites["payload_b64"] = owner_->satelliteReadback_;
    }
    if (owner_->sensorType_ == "Ublox" && owner_->dopMs_ > 0 && nowMs - owner_->dopMs_ <= 45000UL)
    {
        JsonObject dop = doc.createNestedObject("gnss_dop");
        dop["source"] = "ubx_nav_dop";
        dop["age_seconds"] = (nowMs - owner_->dopMs_) / 1000.0;
        dop["hdop"] = owner_->dop_.hdop * 0.01;
        dop["pdop"] = owner_->dop_.pdop * 0.01;
    }
    if (owner_->sensorType_ == "Ublox" && owner_->navigationMs_ > 0 && nowMs - owner_->navigationMs_ <= 45000UL)
    {
        JsonObject quality = doc.createNestedObject("gnss_quality");
        quality["source"] = "ubx_nav_pvt";
        quality["age_seconds"] = (nowMs - owner_->navigationMs_) / 1000.0;
        quality["fix_valid"] = owner_->navigation_.valid;
        quality["fix_type"] = owner_->navigation_.fixType;
        quality["satellites"] = owner_->navigation_.satellites;
        quality["pdop"] = owner_->navigation_.pdop * 0.01;
        quality["hacc_m"] = nullptr;
        doc["satellite_count"] = owner_->navigation_.satellites;
        if (owner_->navigation_.valid)
        {
            quality["hacc_m"] = owner_->navigation_.haccMm * 0.001;
            doc["hacc"] = owner_->navigation_.haccMm;
        }
    }
    else if (owner_->sensorType_ == "Unicorecomm" && owner_->unicoreQualityMs_ > 0 && nowMs - owner_->unicoreQualityMs_ <= 45000UL)
    {
        JsonObject quality = doc.createNestedObject("gnss_quality");
        quality["source"] = "unicore_bestnav_sigma";
        quality["age_seconds"] = (nowMs - owner_->unicoreQualityMs_) / 1000.0;
        quality["hacc_m"] = owner_->unicoreHorizontalSigma_;
        doc["hacc"] = owner_->unicoreHorizontalSigma_ * 1000.0;
    }
    else if (gnss.gstHacc > 0 && gnss.lastGstMs > 0 && nowMs - gnss.lastGstMs <= 15000UL)
    {
        // The legacy hacc field is in mm; gnss_quality.hacc_m is in metres.
        doc["hacc"] = gnss.gstHacc * 1000.0;
        JsonObject quality = doc.createNestedObject("gnss_quality");
        quality["source"] = "nmea_gst";
        quality["age_seconds"] = (nowMs - gnss.lastGstMs) / 1000.0;
        quality["hacc_m"] = gnss.gstHacc;
    }
    JsonObject stats = doc.createNestedObject("gnss_stats");
    stats["rtcm_packets"] = gnss.traffic.rtcmFrames;
    stats["nmea_packets"] = gnss.traffic.nmeaSentences;
    stats["bytes_read"] = gnss.traffic.bytesRead;
    stats["seconds_since_data"] = gnss.hasData ? (nowMs - gnss.lastDataMs) / 1000UL : 0;
    JsonObject parser = stats.createNestedObject("parser_debug");
    parser["rtcm_valid_packets"] = gnss.traffic.rtcmFrames;
    parser["rtcm_decoder"] = false;
    parser["nmea_valid_packets"] = gnss.traffic.nmeaSentences;
}

void BackendAgentStatus::appendNtripStatus(JsonDocument &doc, const JsonObjectConst &service,
                                     bool server1Active, bool server2Active) const
{
    JsonObject stats = doc.createNestedObject("ntrip_stats");
    stats["rtcm_input_bps"] = getRtcmInputBps();
    stats["server1_bps"] = ntripServerBps(1);
    stats["server2_bps"] = ntripServerBps(2);
    stats["server1_connected"] = ntripServerConnected(1);
    stats["server2_connected"] = ntripServerConnected(2);
    doc["bps"] = ntripServerBps(1) + ntripServerBps(2);
    JsonObject status = doc.createNestedObject("ntrip_status");
    JsonObject server1 = status.createNestedObject("server1");
    server1["connected"] = ntripServerConnected(1);
    server1["error"] = ntripServerError(1);
    server1["bps"] = ntripServerBps(1);
    server1["active"] = server1Active;
    JsonObject server2 = status.createNestedObject("server2");
    server2["connected"] = ntripServerConnected(2);
    server2["error"] = ntripServerError(2);
    server2["bps"] = ntripServerBps(2);
    server2["active"] = server2Active;
    status["rtcm_input_bps"] = getRtcmInputBps();
    doc["ntrip_connected"] = ntripServerConnected(1) || ntripServerConnected(2);
    JsonObject streams = doc.createNestedObject("ntrip_stream_state");
    streams["selected_mountpoint"] = jsonString(service, "active_mountpoint");
    for (uint8_t id = 1; id <= 2; ++id)
    {
        const auto prefix = String("server") + String(id);
        const auto active = id == 1 ? server1Active : server2Active;
        const auto onDemand = jsonBool(service, prefix + "_stream_on_demand",
                                       jsonBool(service, "stream_on_demand", false));
        const auto enabled = jsonBool(service, prefix + "_enabled", false);
        const auto configured = owner_->licenseValid_ && owner_->provisioned_ && BackendAgent::effectiveStreamActive(service, id, false);
        JsonObject stream = streams.createNestedObject(prefix);
        stream["enabled"] = enabled;
        stream["on_demand"] = onDemand;
        stream["active"] = active;
        stream["can_push"] = active;
        stream["configured_can_push"] = configured;
        stream["effective_can_push"] = active;
        stream["locked"] = owner_->isServerLocked(id);
        stream["fail_open_forced"] = active && owner_->controlPlaneFailOpen_ && !configured;
        stream["sleep"] = enabled && onDemand && !active;
        stream["connected"] = ntripServerConnected(id);
        stream["bps"] = ntripServerBps(id);
        stream["mountpoint"] = jsonString(service, String("mountpoint") + String(id));
    }
}

void BackendAgentStatus::appendTransportStatus(JsonDocument &doc,
                                         const GnssTelemetrySnapshot &gnss,
                                         uint32_t nowMs, int32_t signal) const
{
    const auto mqtt_connected = owner_->mqttConnected();
    const auto websocket = owner_->websocketConnected();
    JsonObject antenna = doc.createNestedObject("antenna_status");
    const auto gnssOk = gnss.hasData && nowMs - gnss.lastDataMs <= 15000UL;
    antenna["state"] = gnssOk ? "OK" : "FAULT";
    if (!gnssOk)
        antenna["message"] = "Không nhận được dữ liệu GNSS trong 15 giây";
    JsonObject transport = doc.createNestedObject("transport_status");
    transport["mqtt_connected"] = mqtt_connected;
    transport["websocket_connected"] = websocket;
    const char *activeChannel = "none";
    if (websocket)
        activeChannel = "websocket";
    else if (mqtt_connected)
        activeChannel = "mqtt";
    transport["active_channel"] = activeChannel;
    transport["mqtt_broker"] = readPreference("MQTT_SERVER", MQTT_SERVER);
    transport["websocket_host"] = readPreference("BACKEND_HOST", BACKEND_HOST);
    transport["control_plane_fail_open"] = owner_->controlPlaneFailOpen_;
    copyJsonObject(doc, "last_command_result", owner_->lastCommandResult_);
    JsonObject lastStorageAction = doc["system_info"]["nvs"].createNestedObject("last_action");
    const JsonObjectConst lastCommand = doc["last_command_result"];
    lastStorageAction["command_id"] = lastCommand["command_id"];
    lastStorageAction["status"] = lastCommand["status"];
    lastStorageAction["detail"] = lastCommand["detail"];
    JsonObject control = doc.createNestedObject("control_plane_failover");
    control["active"] = owner_->controlPlaneFailOpen_;
    control["stale_after_seconds"] = BACKEND_CONTROL_STALE_MS / 1000UL;
    control["recovery_after_seconds"] = BACKEND_CONTROL_RECOVERY_MS / 1000UL;
    JsonObject acks = control.createNestedObject("last_ack_sequence");
    acks["mqtt"] = owner_->lastMqttAckSequence_;
    acks["websocket"] = owner_->lastWebsocketAckSequence_;
    doc["connected_via"] = isWifiConnection() ? "WIFI" : "GSM";
    doc["rssi_dbm"] = signal;
    doc["free_heap_bytes"] = ESP.getFreeHeap();
    doc["uptime_s"] = millis() / 1000UL;
}

String BackendAgentStatus::buildStatusPayload()
{
    if (!owner_->nvsInventory_.isEmpty() && millis() - owner_->nvsInventoryMs_ >= 60000UL)
        owner_->nvsInventory_.clear();
    if (!owner_->gnssVerification_.isEmpty() && millis() - owner_->gnssVerificationMs_ >= 60000UL)
        owner_->gnssVerification_.clear();
    if (!owner_->satelliteReadback_.isEmpty() && millis() - owner_->satelliteReadbackMs_ > 45000UL)
        owner_->satelliteReadback_.clear();
    if (owner_->versionReadback_.isEmpty() && owner_->receiverInfoMs_ && millis() - owner_->receiverInfoMs_ > 45000UL)
    {
        owner_->versionReadback_.clear();
        owner_->versionReadbackError_.clear();
        owner_->receiverInfoMs_ = 0;
    }
    DynamicJsonDocument doc(STATUS_DOCUMENT_SIZE + 4096
                            + (owner_->baseConfig_.length() > 2 ? std::min<size_t>(owner_->baseConfig_.length() * 2 + 512, CONFIG_DOCUMENT_SIZE) : 0)
                            + (owner_->serviceConfig_.length() > 2 ? std::min<size_t>(owner_->serviceConfig_.length() * 2 + 512, CONFIG_DOCUMENT_SIZE) : 0)
                            + (owner_->autoBaseProgress_.length() > 2 ? std::min<size_t>(owner_->autoBaseProgress_.length() * 2 + 1024, PROGRESS_DOCUMENT_SIZE) : 0)
                            + (owner_->nvsInventory_.isEmpty() ? 0 : owner_->nvsInventory_.length() + 256)
                            + (owner_->gnssVerification_.isEmpty() ? 0 : std::min<size_t>(owner_->gnssVerification_.length() + 256, VERIFICATION_DOCUMENT_SIZE))
                            + (owner_->satelliteReadback_.isEmpty() ? 0 : owner_->satelliteReadback_.length() + 256)
                            + (owner_->receiverInfoMs_ ? owner_->versionReadback_.length() + owner_->versionReadbackError_.length() + 256 : 0));
    const size_t serviceDocSize = owner_->serviceConfig_.length() > 2 ? std::min<size_t>(owner_->serviceConfig_.length() * 2 + 128, CONFIG_DOCUMENT_SIZE) : 256;
    DynamicJsonDocument serviceDoc(serviceDocSize < 256 ? 256 : serviceDocSize);
    deserializeJson(serviceDoc, owner_->serviceConfig_);
    const JsonObjectConst service = serviceDoc.as<JsonObjectConst>();
    const auto server1Active = owner_->licenseValid_ && owner_->provisioned_ && !owner_->isServerLocked(1) && BackendAgent::effectiveStreamActive(service, 1, owner_->controlPlaneFailOpen_);
    const auto server2Active = owner_->licenseValid_ && owner_->provisioned_ && !owner_->isServerLocked(2) && BackendAgent::effectiveStreamActive(service, 2, owner_->controlPlaneFailOpen_);
    const auto onDemand = jsonBool(service, "stream_on_demand", false);
    const GnssTelemetrySnapshot gnss = getGnssTelemetrySnapshot();
    const uint32_t nowMs = millis();
    const int32_t signal = isWifiConnection() ? WiFi.RSSI() : getModem().getSignalQuality();
    const auto timestamp = epochString();
    owner_->appendStatusFields(doc, owner_->statusForPayload(server1Active || server2Active, onDemand),
                       gnss, nowMs, timestamp);
    owner_->appendAutoBaseProgress(doc, gnss, nowMs);
    owner_->appendSystemInfo(doc, nowMs, timestamp);
    owner_->appendGnssStatus(doc, gnss, nowMs);
    owner_->appendNtripStatus(doc, service, server1Active, server2Active);
    owner_->appendTransportStatus(doc, gnss, nowMs, signal);
    if (doc.capacity() == 0)
    {
        Serial.printf("[BACKEND][ERROR] Status doc malloc failed (free=%u)\n",
                      ESP.getFreeHeap());
        return String();
    }
    if (doc.overflowed())
    {
        Serial.printf("[BACKEND][ERROR] Status doc overflowed (usage=%u, cap=%u)\n",
                      doc.memoryUsage(), doc.capacity());
        return String();
    }
    const size_t expected = measureJson(doc);
    String payload;
    payload.reserve(expected + 8);
    if (const size_t written = serializeJson(doc, payload); written != expected)
    {
        Serial.printf("[BACKEND][ERROR] Status serialize mismatch (written=%u, expected=%u)\n",
                      written, expected);
        return String();
    }
    return payload;
}
