#include "functions/backend/Backend_Agent.h"
#include "functions/backend/Backend_Agent_Internal.h"
#include "functions/backend/Backend_Agent_Websocket.h"

#include "Prog_Config.h"
#include "functions/mqtt/MQTT_Manager.h"
#include "functions/ntrip/ntrip_base.h"
#include "functions/ntrip/RTCM_Receiver.h"
#include "functions/backend/Device_Token.h"
#include "functions/gnss/Unicore_Identification.h"
#include "functions/gnss/Ubx_Reply.h"
#include "hardware/Connection_type.h"
#include "hardware/Sim_handler.h"
#include "hardware/Wifi_handler.h"

#include <ArduinoJson.h>
#include <Preferences.h>
#include <time.h>
#include <array>
#include <cstddef>
#include <vector>
#include <ctype.h>
#include <cstdlib>
#include <cstring>
#include <cstdio>
#include <cmath>

#if !defined(NATIVE_BUILD)
#include <esp_random.h>
#include <esp_system.h>

using namespace BackendAgentInternal;
#endif


namespace BackendAgentInternal
{

    constexpr size_t MAX_NMEA_PACKET = 512;
    constexpr size_t MAX_RTCM_PACKET = 1030;
    constexpr size_t NMEA_QUEUE_LENGTH = 16;
#if BACKEND_PUBLISH_RAW_RTCM
    constexpr size_t RTCM_QUEUE_LENGTH = 4;
#endif

    struct DataPacket
    {
        uint16_t length = 0;
        std::array<uint8_t, MAX_RTCM_PACKET> data = {};
    };

    struct NmeaPacket
    {
        uint16_t length = 0;
        std::array<uint8_t, MAX_NMEA_PACKET> data = {};
    };

    String epochString()
    {
        if (const time_t now = time(nullptr); now > 1700000000)
        {
            return String(static_cast<unsigned long>(now));
        }
        // Before clock synchronization, report uptime seconds rather than Unix time.
        return String(millis() / 1000UL);
    }

    bool jsonBool(JsonObjectConst object, const String &key, bool fallback)
    {
        const JsonVariantConst value = object[key.c_str()];
        if (value.isNull())
        {
            return fallback;
        }
        if (value.is<bool>())
        {
            return value.as<bool>();
        }
        if (value.is<const char *>())
        {
            const String text = value.as<String>();
            if (text.equalsIgnoreCase("true") || text == "1" || text.equalsIgnoreCase("on"))
            {
                return true;
            }
            if (text.equalsIgnoreCase("false") || text == "0" || text.equalsIgnoreCase("off"))
            {
                return false;
            }
        }
        return value.as<int>() != 0;
    }

    String jsonString(JsonObjectConst object, const String &key, const String &fallback)
    {
        const JsonVariantConst value = object[key.c_str()];
        if (value.isNull())
        {
            return fallback;
        }
        return value.as<String>();
    }

    bool copyJsonObject(JsonDocument &target, const char *key, const String &serialized)
    {
        const size_t maxCapacity = std::strcmp(key, "auto_base_progress") == 0 ? PROGRESS_DOCUMENT_SIZE : CONFIG_DOCUMENT_SIZE;
        const size_t neededCapacity = serialized.length() * 2 + 128;
        const size_t capacity = std::min(neededCapacity < 256 ? 256 : neededCapacity, maxCapacity);
        DynamicJsonDocument source(capacity);
        if (deserializeJson(source, serialized) != DeserializationError::Ok || !source.is<JsonObject>())
        {
            return false;
        }
        JsonObject destination = target.createNestedObject(key);
        return destination.set(source.as<JsonObjectConst>()) && !target.overflowed();
    }

} // namespace BackendAgentInternal

namespace
{
#if BACKEND_WEBSOCKET_ENABLED
    WiFiClient &backendWebsocketWifiClient()
    {
        static WiFiClient client;
        return client;
    }
#endif
    TinyGsmClient &backendWebsocketGsmClient()
    {
        static TinyGsmClient client(getModem(), 3);
        return client;
    }
}

void initializeBackendGsmClient()
{
    (void)backendWebsocketGsmClient();
}

BackendAgent::BackendAgent()
{
    BackendAgentCore::setOwner(this);
    BackendAgentTransport::setOwner(this);
    BackendAgentCommands::setOwner(this);
    BackendAgentGnss::setOwner(this);
    BackendAgentStartup::setOwner(this);
    BackendAgentStatus::setOwner(this);
    BackendAgentStorage::setOwner(this);
    BackendAgentWorkflowRuntime::setOwner(this);
    BackendAgentAutoBase::setOwner(this);
    BackendAgentReferenceCheck::setOwner(this);
}
BackendAgent::~BackendAgent() = default;

BackendAgent &backendAgent()
{
    static BackendAgent instance;
    return instance;
}

void BackendAgent::begin()
{
    // Image verification uses shared bootloader mappings; do it once before tasks.
    firmwareSize_ = ESP.getSketchSize();
    loadPreferences();
    ensureDefaultServiceConfig();

    if (!autoBaseLocationQueue_)
        autoBaseLocationQueue_ = xQueueCreate(1, sizeof(AutoBaseLocationReply));
    if (!nmeaQueue_)
    {
        nmeaQueue_ = xQueueCreate(NMEA_QUEUE_LENGTH, sizeof(NmeaPacket));
    }
#if BACKEND_PUBLISH_RAW_RTCM
    if (!rtcmQueue_)
    {
        rtcmQueue_ = xQueueCreate(RTCM_QUEUE_LENGTH, sizeof(DataPacket));
    }
#endif
#if BACKEND_WEBSOCKET_ENABLED
    if (!websocket_)
    {
        websocket_ = std::make_unique<BackendAgentWebsocket>(this);
    }
#endif
    // Initialize the WebSocket endpoint with the restored device identity and token.
    setupWebsocket();
    lastStatusMs_ = 0;
    lastControlCheckMs_ = millis();
    statusDirty_ = true;
    workflowCancelRequested_ = false;
    workflowTask_ = nullptr;
}

void BackendAgent::setDetectedChipIfUnknown(const String &chipType)
{
    if ((sensorType_ == "UNKNOWN" || sensorType_.isEmpty()) && (chipType == "Ublox" || chipType == "Unicorecomm"))
    {
        sensorType_ = chipType;
        saveStatePreferences();
        Serial.printf("[GNSS] Nhan dien chip thu dong: %s (da luu NVS)\n", sensorType_.c_str());
        markStatusDirty();
    }
}

void BackendAgentCore::saveDetectedChip(const char *chipType)
{
    owner_->sensorType_ = chipType;
    owner_->saveStatePreferences();
    owner_->markStatusDirty();
}

bool BackendAgentCore::probeUnicore(Stream &stream, String &identityLine) const
{
    stream.print("VERSIONA\r\n");
    UnicoreIdentification identity;
    const uint32_t startMs = millis();
    while (millis() - startMs < 1000)
    {
        while (stream.available())
        {
            if (identity.feed(static_cast<uint8_t>(stream.read())))
            {
                identityLine = identity.line.data();
                return true;
            }
        }
        delay(10);
    }
    return false;
}

bool BackendAgentCore::probeUblox(Stream &stream) const
{
    while (stream.available())
        stream.read();
    const std::array<uint8_t, 8> ubxMonVer = {0xB5, 0x62, 0x0A, 0x04, 0x00, 0x00, 0x0E, 0x34};
    stream.write(ubxMonVer.data(), ubxMonVer.size());

    const uint32_t startMs = millis();
    UbxReplyBuffer<512> reply;
    while (millis() - startMs < 1000)
    {
        while (stream.available())
        {
            if (reply.feed(static_cast<uint8_t>(stream.read())) && reply.length >= 48
                && reply.frame[2] == 0x0A && reply.frame[3] == 0x04)
                return true;
        }
        if (millis() - startMs > 150 && reply.used == 0 && !stream.available())
            return false;
        delay(10);
    }
    return false;
}

bool BackendAgentCore::probePassiveUblox(Stream &stream) const
{
    const uint32_t startMs = millis();
    String passiveStr;
    while (millis() - startMs < 300)
    {
        while (stream.available())
        {
            if (const auto b = static_cast<uint8_t>(stream.read()); b >= 32 && b <= 126)
                passiveStr += static_cast<char>(b);
            if (passiveStr.length() >= 512)
                break;
        }
        if (passiveStr.indexOf("$PUBX") >= 0)
            return true;
        if (millis() - startMs > 150 && passiveStr.isEmpty() && !stream.available())
            return false;
        delay(10);
    }
    return false;
}

bool BackendAgent::detectGnssChip(Stream &stream, bool force)
{
    if (!force && sensorType_ != "UNKNOWN" && !sensorType_.isEmpty())
        return true;

    while (stream.available())
        stream.read();

    if (String identityLine; probeUnicore(stream, identityLine))
    {
        saveDetectedChip("Unicorecomm");
        Serial.printf("[GNSS] => Phat hien chip: Unicorecomm (phan hoi: %s)\n",
                      identityLine.c_str());
        return true;
    }

    if (probeUblox(stream))
    {
        saveDetectedChip("Ublox");
        Serial.println("[GNSS] => Phat hien chip: Ublox (ZED-F9P qua UBX-MON-VER)");
        return true;
    }

    if (probePassiveUblox(stream))
    {
        saveDetectedChip("Ublox");
        Serial.println("[GNSS] => Phat hien chip: Ublox (qua $PUBX NMEA)");
        return true;
    }

    return false;
}

void BackendAgent::setAgentState(const String &state)
{
    agentState_ = state;
    agentState_.toLowerCase();
    markStatusDirty();
}

String BackendAgentTransport::normalAgentState() const
{
    if (owner_->stationLock_.all)
        return "locked";
    if (!owner_->licenseValid_)
        return "awaiting_license";
    return owner_->provisioned_ ? "online" : "unprovisioned";
}

void BackendAgentTransport::markStatusDirty()
{
    owner_->statusDirty_ = true;
}

String BackendAgent::serviceConfigJson() const { return serviceConfig_; }

String BackendAgentTransport::statusTopic() const
{
    return String("pi/devices/") + owner_->serialNumber_ + "/status";
}

String BackendAgentTransport::rawDataTopic() const
{
    return String("pi/devices/") + owner_->serialNumber_ + "/raw_data";
}

String BackendAgentTransport::commandTopic() const
{
    return String("pi/devices/") + owner_->serialNumber_ + "/command";
}

String BackendAgentTransport::controlAckTopic() const
{
    return String("pi/devices/") + owner_->serialNumber_ + "/control_ack";
}

bool BackendAgent::effectiveStreamActive(const JsonObjectConst &service,
                                         uint8_t serverId,
                                         bool failOpen)
{
    if (serverId < 1 || serverId > 2)
        return false;
    const auto prefix = String("server") + String(serverId);
    if (const auto enabled = jsonBool(service, prefix + "_enabled", false); !enabled)
        return false;
    const auto globalOnDemand = jsonBool(service, "stream_on_demand", false);
    const auto onDemand = jsonBool(service, prefix + "_stream_on_demand", globalOnDemand);
    const auto active = jsonBool(service, prefix + "_stream_active",
                                 jsonBool(service, "stream_active", !onDemand));
    return failOpen || !onDemand || active;
}

bool BackendAgent::mqttConnected() const
{
    return mqttConnected_ && mqttClient().connected();
}

bool BackendAgent::websocketConnected() const
{
    return websocketConnected_ && websocket_ && websocket_->connected();
}

void BackendAgent::publishStatus(bool force)
{
    if (serialNumber_.isEmpty())
        return;
    if (statusDirty_)
        force = true;
    if (!force && millis() - lastStatusMs_ < BACKEND_STATUS_INTERVAL_MS)
    {
        return;
    }
    statusDirty_ = false;
    if (statusSequence_ == 0)
        controlPlaneArmedMs_ = millis();
    lastStatusMs_ = millis();
    ++statusSequence_;
    const auto payload = buildStatusPayload();
    if (payload.isEmpty())
    {
        Serial.println("[BACKEND][ERROR] Cannot build complete status payload");
        return;
    }
    if (mqttConnected())
    {
        const auto sent = mqttClient().publish(statusTopic().c_str(), payload.c_str(), true);
        if (!sent || !statusPublishConfirmed_)
        {
            Serial.printf("[BACKEND][MQTT] STATUS %s topic=%s bytes=%u\n",
                          sent ? "SENT" : "FAILED", statusTopic().c_str(),
                          payload.length());
        }
        statusPublishConfirmed_ = sent;
    }
    if (websocketConnected())
    {
        DynamicJsonDocument message(256);
        message["type"] = "status_update";
        message["payload"] = serialized(payload.c_str());
        String websocketPayload;
        serializeJson(message, websocketPayload);
        websocket_->sendText(websocketPayload);
    }
}

String BackendAgent::lwtPayload() const
{
    return buildLwtPayload();
}

void BackendAgent::onMqttConnected()
{
    mqttConnected_ = true;
    statusPublishConfirmed_ = false;
    Serial.println("[BACKEND][MQTT] Kenh MQTT san sang nhan lenh.");
    publishStatus(true);
}

void BackendAgent::onNetworkChanged()
{
    onMqttDisconnected();
    statusDirty_ = true;
    refreshWebsocket();
}

void BackendAgent::onMqttDisconnected()
{
    mqttConnected_ = false;
}

void BackendAgent::enqueueNmea(const uint8_t *data, size_t length)
{
    if (!nmeaQueue_ || !data || length == 0)
        return;
    NmeaPacket packet;
    packet.length = static_cast<uint16_t>(min(length, MAX_NMEA_PACKET - 1));
    memcpy(packet.data.data(), data, packet.length);
    packet.data[packet.length] = 0;
    if (xQueueSend(nmeaQueue_, &packet, 0) != pdTRUE)
    {
        NmeaPacket discarded;
        xQueueReceive(nmeaQueue_, &discarded, 0);
        xQueueSend(nmeaQueue_, &packet, 0);
    }
}

void BackendAgent::enqueueRtcm(const uint8_t *data, size_t length) const
{
#if BACKEND_PUBLISH_RAW_RTCM
    if (!rtcmQueue_ || !data || length == 0 || length > MAX_RTCM_PACKET)
        return;
    DataPacket packet;
    packet.length = static_cast<uint16_t>(length);
    memcpy(packet.data.data(), data, packet.length);
    if (xQueueSend(rtcmQueue_, &packet, 0) != pdTRUE)
    {
        DataPacket discarded;
        xQueueReceive(rtcmQueue_, &discarded, 0);
        xQueueSend(rtcmQueue_, &packet, 0);
    }
#else
    (void)data;
    (void)length;
#endif
}

void BackendAgentTransport::drainDataQueues()
{
    NmeaPacket nmea;
    while (owner_->nmeaQueue_ && xQueueReceive(owner_->nmeaQueue_, &nmea, 0) == pdTRUE)
    {
        auto delivered = false;
        if (owner_->mqttConnected())
        {
            delivered = mqttClient().publish(owner_->rawDataTopic().c_str(), nmea.data.data(), nmea.length);
        }
        if (!delivered && owner_->websocketConnected())
        {
            DynamicJsonDocument message(1024);
            message["type"] = "nmea_update";
            message["payload"] = reinterpret_cast<const char *>(nmea.data.data());
            String serialized;
            serializeJson(message, serialized);
            delivered = owner_->websocket_->sendText(serialized);
        }
        if (!delivered)
        {
            // Preserve telemetry across a short transport outage; the queue
            // has a bounded size and enqueueNmea() drops the oldest item when
            // it is full.
            xQueueSendToFront(owner_->nmeaQueue_, &nmea, 0);
            break;
        }
    }

#if BACKEND_PUBLISH_RAW_RTCM
    DataPacket rtcm;
    while (owner_->rtcmQueue_ && xQueueReceive(owner_->rtcmQueue_, &rtcm, 0) == pdTRUE)
    {
        if (!owner_->mqttConnected() || !mqttClient().publish(owner_->rawDataTopic().c_str(), rtcm.data.data(), rtcm.length))
        {
            xQueueSendToFront(owner_->rtcmQueue_, &rtcm, 0);
            break;
        }
    }
#endif
}

void BackendAgentTransport::setupWebsocket() const
{
#if BACKEND_WEBSOCKET_ENABLED
    if (!owner_->websocket_)
        return;
    const auto host = readPreference("BACKEND_HOST", BACKEND_HOST);
    appPrefs().begin("myPrefs", true);
    const uint16_t port = appPrefs().getUShort("BACKEND_PORT", BACKEND_WEBSOCKET_PORT);
    appPrefs().end();
    const auto path = String("/ws/pi/") + owner_->serialNumber_ + (owner_->licenseToken_.isEmpty() ? String() : String("?token=") + urlEncode(owner_->licenseToken_));
    if (isWifiConnection())
    {
        owner_->websocket_->begin(host, port, path, backendWebsocketWifiClient());
    }
    else
    {
        owner_->websocket_->begin(host, port, path, backendWebsocketGsmClient());
    }
#endif
}

void BackendAgentTransport::refreshWebsocket()
{
    if (!owner_->websocket_)
        return;
    owner_->websocket_->disconnect(false);
    owner_->setupWebsocket();
}

void BackendAgentTransport::loopWebsocket() const
{
#if BACKEND_WEBSOCKET_ENABLED
    if (owner_->websocket_)
        owner_->websocket_->loop();
#endif
}

void BackendAgentTransport::evaluateControlPlaneFailover()
{
    if (millis() - owner_->lastControlCheckMs_ < 2000UL)
        return;
    owner_->lastControlCheckMs_ = millis();
    if (!owner_->licenseValid_ || !owner_->provisioned_)
    {
        owner_->controlPlaneFailOpen_ = false;
        owner_->recoveryStartedMs_ = 0;
        return;
    }
    if (owner_->statusSequence_ <= 0 || owner_->workflowActive())
        return;

    const uint32_t now = millis();
    const auto mqttStale = owner_->lastMqttAckMs_ == 0
                               ? now - owner_->controlPlaneArmedMs_ >= BACKEND_CONTROL_STALE_MS
                               : now - owner_->lastMqttAckMs_ >= BACKEND_CONTROL_STALE_MS;
    const auto websocketStale = owner_->lastWebsocketAckMs_ == 0
                                    ? now - owner_->controlPlaneArmedMs_ >= BACKEND_CONTROL_STALE_MS
                                    : now - owner_->lastWebsocketAckMs_ >= BACKEND_CONTROL_STALE_MS;

    if (!owner_->controlPlaneFailOpen_ && mqttStale && websocketStale)
    {
        owner_->controlPlaneFailOpen_ = true;
        owner_->failOpenEntrySequence_ = owner_->statusSequence_;
        owner_->recoveryStartedMs_ = 0;
        Serial.println("[BACKEND][FAIL-SAFE] MQTT va WebSocket ACK deu stale; mo stream RTCM.");
        setupNTRIP();
        connectNTRIP();
        return;
    }

    if (owner_->controlPlaneFailOpen_)
    {
        const auto freshAck = (owner_->lastMqttAckSequence_ > owner_->failOpenEntrySequence_) || (owner_->lastWebsocketAckSequence_ > owner_->failOpenEntrySequence_);
        if (freshAck && (!mqttStale || !websocketStale))
        {
            if (owner_->recoveryStartedMs_ == 0)
                owner_->recoveryStartedMs_ = now;
            if (now - owner_->recoveryStartedMs_ >= BACKEND_CONTROL_RECOVERY_MS)
            {
                owner_->controlPlaneFailOpen_ = false;
                owner_->recoveryStartedMs_ = 0;
                Serial.println("[BACKEND][FAIL-SAFE] Backend ACK da tro lai; phuc hoi stream config.");
                setupNTRIP();
                connectNTRIP();
            }
        }
        else
        {
            owner_->recoveryStartedMs_ = 0;
        }
    }
}

void BackendAgent::loop()
{
    if (!websocket_)
        setupWebsocket();
    loopWebsocket();
    drainDataQueues();
    evaluateControlPlaneFailover();

    retryUnknownChipProbe();

    if (!baseStartupAttempted_ && sensorType_ != "UNKNOWN" && !sensorType_.isEmpty())
        initializeBaseAtBoot(GnssCmdBuilder::sensorTypeFromString(sensorType_));

    startBootAutoBaseWhenReady();
    pollGnssStatus();
    publishStatus(false);
}

void BackendAgentTransport::retryUnknownChipProbe()
{
    // Retry an unidentified receiver every 8 seconds while no base workflow is running.
    if (owner_->sensorType_ != "UNKNOWN" && !owner_->sensorType_.isEmpty())
        return;

    const uint32_t now = millis();
    if (now - owner_->lastChipProbeMs_ < 8000UL || owner_->workflowActive())
        return;

    owner_->lastChipProbeMs_ = now;
    if (!rtcmBufferMutex() || xSemaphoreTake(rtcmBufferMutex(), pdMS_TO_TICKS(MUTEX_TIMEOUT_MS)) != pdTRUE)
    {
        return;
    }

    if (!gnssSerialMutex() || xSemaphoreTake(gnssSerialMutex(), pdMS_TO_TICKS(MUTEX_TIMEOUT_MS)) != pdTRUE)
    {
        xSemaphoreGive(rtcmBufferMutex());
        return;
    }

    owner_->detectGnssChip(Serial1);
    xSemaphoreGive(gnssSerialMutex());
    xSemaphoreGive(rtcmBufferMutex());
}

void BackendAgentTransport::handleControlAck(const String &source, const String &message, bool retained)
{
    if (retained)
        return;
    DynamicJsonDocument doc(4096);
    if (deserializeJson(doc, message) != DeserializationError::Ok)
        return;
    if (doc["type"] != "control_plane_ack")
        return;
    if (doc["status_boot_id"].as<String>() != owner_->statusBootId_)
        return;
    if (doc["serial"].as<String>() != owner_->serialNumber_)
        return;
    const int32_t sequence = doc["status_sequence"] | -1;
    if (sequence < 0)
        return;
    if (const JsonObjectConst location = doc["auto_base_location"].as<JsonObjectConst>();
        owner_->autoBaseLocationQueue_
        && owner_->workflowActive() && !location.isNull()
        && measureJson(location) < AutoBaseLocationReply::capacity)
    {
        AutoBaseLocationReply reply{};
        serializeJson(location, reply.json.data(), reply.json.size());
        xQueueOverwrite(owner_->autoBaseLocationQueue_, &reply);
    }
    if (source == "mqtt")
    {
        if (sequence > owner_->lastMqttAckSequence_)
        {
            owner_->lastMqttAckSequence_ = sequence;
            owner_->lastMqttAckMs_ = millis();
        }
    }
    else
    {
        if (sequence > owner_->lastWebsocketAckSequence_)
        {
            owner_->lastWebsocketAckSequence_ = sequence;
            owner_->lastWebsocketAckMs_ = millis();
        }
    }
}

void BackendAgent::onMqttMessage(const char *topic, const uint8_t *payload, size_t length)
{
    if (!topic || !payload || length == 0)
        return;
    const String topicString(topic);
    String message;
    message.reserve(length + 1);
    for (size_t i = 0; i < length; ++i)
        message += static_cast<char>(payload[i]);

    if (topicString == controlAckTopic())
    {
        handleControlAck("mqtt", message, false);
        return;
    }
    if (topicString == commandTopic() || topicString == String("pi/devices/") + serialNumber_ + "/commands" || topicString == String("pi/device/") + serialNumber_ + "/command")
    {
        handleCommand("mqtt", message);
    }
}

void BackendAgentTransport::handleWebsocketText(const String &message)
{
    DynamicJsonDocument envelope(4096);
    if (deserializeJson(envelope, message) != DeserializationError::Ok)
        return;
    if (envelope["type"] == "control_plane_ack")
    {
        owner_->handleControlAck("websocket", message, false);
        return;
    }
    owner_->handleCommand("websocket", message);
}


bool backendDeviceLocked(uint8_t serverId) { return serverId == 0 ? backendAgent().isLocked() : backendAgent().isServerLocked(serverId); }
bool backendControlPlaneFailOpen() { return backendAgent().controlPlaneFailOpen(); }
bool backendDeviceProvisioned() { return backendAgent().isProvisioned(); }
bool backendLicenseValid() { return backendAgent().licenseValid(); }
bool backendBaseStartupConfigured() { return backendAgent().baseStartupConfigured(); }
