#include "functions/backend/Backend_Agent.h"
#include "functions/backend/Backend_Agent_Internal.h"
#include "Prog_Config.h"
#include "functions/ntrip/ntrip_base.h"
#include "functions/ntrip/ntrip_rover.h"
#include "functions/ntrip/RTCM_Receiver.h"
#include "functions/backend/Base_Sample.h"
#include <array>
#include <cmath>
#include <cstring>
#include <limits>
#include <strings.h>
#include <vector>

#include "functions/gnss/Ubx_Reply.h"
#include "functions/gnss/ublox_commands.h"
#include "functions/gnss/Unicore_Reply.h"
#include <cstdio>
#include <cstdlib>

using namespace BackendAgentInternal;


namespace
{
    double coordinateNumber(JsonVariantConst value)
    {
        if (value.isNull())
            return NAN;
        if (value.is<const char *>())
        {
            const char *text = value.as<const char *>();
            char *end = nullptr;
            const double number = std::strtod(text, &end);
            return end != text && *end == '\0' && std::isfinite(number) ? number : NAN;
        }
        return value.is<double>() ? value.as<double>() : NAN;
    }
    void appendAutoBaseDatumReport(JsonDocument &report, const Vn2000Datum &datum,
                                   double northing, double easting, double projectedHeight,
                                   bool vngeonet, bool transformed)
    {
        const auto numberText = [](double number)
        {
            std::array<char, 32> text{};
            snprintf(text.data(), text.size(), "%.17g", number);
            return String(text.data());
        };
        if (transformed && std::abs(datum.projection.scale - 0.9999) < 1e-9)
            report["zone_width_deg"] = 3;
        else if (transformed && std::abs(datum.projection.scale - 0.9996) < 1e-9)
            report["zone_width_deg"] = 6;
        report["rtcm1025_used"] = transformed && datum.messages.has1025;
        if (datum.messages.has1025)
        {
            JsonObject projection = report.createNestedObject("rtcm1025");
            projection["raw_l0"] = String(static_cast<long long>(datum.projection.longitudeRaw));
            projection["raw_k0"] = datum.projection.scaleRaw;
            projection["projection_type"] = datum.projection.type;
            projection["l0_deg"] = numberText(datum.projection.centralMeridianDeg);
            projection["k0"] = numberText(datum.projection.scale);
            projection["false_easting"] = numberText(datum.projection.falseEasting);
            projection["false_northing"] = numberText(datum.projection.falseNorthing);
            projection["frame_hex"] = datum.projection.frameHex.data();
            projection["frame_bytes"] = datum.projection.frameBytes;
            projection["frame_truncated"] = datum.projection.frameBytes > 32;
        }
        if (datum.messages.count1021) report["received_messages"]["1021"] = datum.messages.count1021;
        if (datum.messages.count1023) report["received_messages"]["1023"] = datum.messages.count1023;
        if (datum.messages.count1025) report["received_messages"]["1025"] = datum.messages.count1025;
        if (vngeonet && transformed)
        {
            report["zone_width_source"] = "inferred_from_k0";
            report["parameter_source"] = "rtcm1021";
            report["residual_source"] = datum.messages.has1023 ? "rtcm1023" : "none";
            report["projected_coord"]["north"] = numberText(northing);
            report["projected_coord"]["east"] = numberText(easting);
            report["projected_coord"]["h"] = numberText(projectedHeight);
            JsonObject parameters = report.createNestedObject("parameters");
            parameters["dX"] = numberText(datum.helmert.dX); parameters["dY"] = numberText(datum.helmert.dY); parameters["dZ"] = numberText(datum.helmert.dZ);
            parameters["rX"] = numberText(datum.helmert.rX); parameters["rY"] = numberText(datum.helmert.rY); parameters["rZ"] = numberText(datum.helmert.rZ);
            parameters["kT"] = numberText(datum.helmert.kT);
            parameters["resB"] = numberText(datum.residuals.resB); parameters["resL"] = numberText(datum.residuals.resL); parameters["resH"] = numberText(datum.residuals.resH);
            parameters["resN"] = numberText(datum.residuals.resN); parameters["resE"] = numberText(datum.residuals.resE); parameters["resHS"] = numberText(datum.residuals.resHS);
        }
        else
            report["parameter_source"] = "not_used";
    }

    bool acceptAutoBaseLocationReply(JsonObjectConst response, const String &requestId,
                                     double latitude, double longitude, double altitude,
                                     JsonDocument &location)
    {
        if (response["request_id"].as<String>() != requestId)
            return false;
        JsonObjectConst result = response["location"].as<JsonObjectConst>();
        JsonObjectConst echoed = result["input_coord"].as<JsonObjectConst>();
        const double lat = coordinateNumber(echoed["lat"]);
        const double lon = coordinateNumber(echoed["lon"]);
        if (const double alt = coordinateNumber(echoed["alt"]); !std::isfinite(lat) || !std::isfinite(lon) || !std::isfinite(alt)
            || std::abs(lat - latitude) > 1e-9 || std::abs(lon - longitude) > 1e-9
            || std::abs(alt - altitude) > 0.00011)
            return false;
        location.set(result);
        return !location.overflowed();
    }
} // namespace

void BackendAgentWorkflowRuntime::setWorkflowProgress(const String &phase, const uint8_t step,
                                       const uint8_t total, const String &details)
{
    DynamicJsonDocument progress(PROGRESS_DOCUMENT_SIZE);
    progress["phase"] = phase;
    progress["step"] = step;
    progress["total_steps"] = total;
    progress["updated_at"] = epochString().toInt();

    if (!details.isEmpty())
    {
        DynamicJsonDocument extra(AUTO_BASE_RESULT_SIZE);
        if (deserializeJson(extra, details) == DeserializationError::Ok && extra.is<JsonObject>())
        {
            for (JsonPairConst pair : extra.as<JsonObjectConst>())
            {
                progress[String(pair.key().c_str())] = pair.value();
            }
        }
    }
    owner_->autoBaseProgress_.clear();
    serializeJson(progress, owner_->autoBaseProgress_);
    owner_->markStatusDirty();
}

bool BackendAgentWorkflowRuntime::startWorkflow(const String &kind, const String &payload)
{
    if (owner_->workflowTask_ != nullptr)
        return false;
    owner_->workflowKind_ = kind;
    owner_->workflowPayload_ = payload;
    owner_->workflowCancelRequested_ = false;
    if (const BaseType_t created = xTaskCreatePinnedToCore(
        &BackendAgentWorkflowRuntime::workflowTaskThunk,
        "Backend Workflow",
        12288,
        owner_,
        1,
        &owner_->workflowTask_,
        1); created != pdPASS)
    {
        owner_->workflowKind_ = String();
        owner_->workflowPayload_ = String();
        owner_->workflowTask_ = nullptr;
        return false;
    }
    return true;
}

void BackendAgentWorkflowRuntime::requestWorkflowStop()
{
    if (owner_->workflowTask_ != nullptr)
        owner_->workflowCancelRequested_ = true;
}

// FreeRTOS TaskFunction_t requires void*. startWorkflow passes this as the context.
void BackendAgentWorkflowRuntime::workflowTaskThunk(void *parameter)
{
    if (auto *agent = static_cast<BackendAgent *>(parameter); agent)
    {
        agent->runWorkflow();
        agent->workflowPayload_ = String();
        agent->workflowKind_ = String();
        agent->workflowCancelRequested_ = false;
        agent->workflowTask_ = nullptr;
    }
    vTaskDelete(nullptr);
}

bool BackendAgentWorkflowRuntime::restartConfiguredNtrip(bool transportLocked) const
{
    if (!transportLocked && (!tcpStreamMutex() || xSemaphoreTake(tcpStreamMutex(), pdMS_TO_TICKS(MUTEX_TIMEOUT_MS * 4)) != pdTRUE))
    {
        return false;
    }
    stopNtripRover();
    setupNTRIP();
    connectNTRIP();
    if (!transportLocked)
        xSemaphoreGive(tcpStreamMutex());
    return true;
}

int BackendAgentWorkflowRuntime::loopNtripRoverLocked() const
{
    if (!tcpStreamMutex() || xSemaphoreTake(tcpStreamMutex(), pdMS_TO_TICKS(MUTEX_TIMEOUT_MS)) != pdTRUE)
    {
        // Contention is not a caster disconnect; let the workflow retry on
        // its next pass without touching a TinyGSM socket concurrently.
        return 200;
    }
    const auto result = loopNtripRover();
    xSemaphoreGive(tcpStreamMutex());
    return result;
}

bool BackendAgentWorkflowRuntime::stopNtripRoverLocked() const
{
    if (!tcpStreamMutex() || xSemaphoreTake(tcpStreamMutex(), pdMS_TO_TICKS(MUTEX_TIMEOUT_MS * 4)) != pdTRUE)
    {
        return false;
    }
    stopNtripRover();
    xSemaphoreGive(tcpStreamMutex());
    return true;
}

bool BackendAgentWorkflowRuntime::waitForUnicoreReply(UnicoreReply &reply, const bool written) const
{
    const uint32_t started = millis();
    while (written && millis() - started < 8000UL)
    {
        while (Serial1.available())
        {
            if (reply.feed(static_cast<uint8_t>(Serial1.read())))
                return true;
        }
        vTaskDelay(pdMS_TO_TICKS(5));
    }
    return false;
}

void BackendAgentWorkflowRuntime::handleUnicoreAck(const UnicoreReply &reply, const uint8_t *data,
                                    const size_t length)
{
    Serial.printf("[GNSS][UNICORE] ACK OK: %s\n", reply.line.data());
    if (!std::strcmp(reply.key.data(), "mode"))
    {
        String command;
        command.reserve(length);
        for (size_t i = 0; i < length; ++i)
            command += static_cast<char>(data[i]);
        command.trim();
        command.toLowerCase();
        unsigned long target = 0;
        owner_->surveyInMonitoring_ = std::sscanf(command.c_str(), "mode base time %lu", &target) == 1 && target > 0;
        owner_->surveyInStartedMs_ = owner_->surveyInMonitoring_ ? millis() : 0;
        owner_->surveyInTargetSeconds_ = owner_->surveyInMonitoring_ ? target : 0;
        if (owner_->surveyInMonitoring_)
            owner_->surveyInResultPending_ = true;
    }
    if (!std::strcmp(reply.key.data(), "freset") || !std::strcmp(reply.key.data(), "reset"))
        delay(2000);
}

bool BackendAgentWorkflowRuntime::writeUnicoreCommand(const uint8_t *data, size_t length, String &error)
{
    UnicoreReply reply(data, length);
    if (!reply.key[0])
    {
        error = "invalid Unicore ASCII command";
        return false;
    }
    if (!rtcmBufferMutex() || xSemaphoreTake(rtcmBufferMutex(), pdMS_TO_TICKS(MUTEX_TIMEOUT_MS)) != pdTRUE)
    {
        error = "GNSS command port is busy";
        return false;
    }
    if (!gnssSerialMutex() || xSemaphoreTake(gnssSerialMutex(), pdMS_TO_TICKS(MUTEX_TIMEOUT_MS)) != pdTRUE)
    {
        xSemaphoreGive(rtcmBufferMutex());
        error = "GNSS reader is busy";
        return false;
    }
    while (Serial1.available())
        Serial1.read();
    const auto written = Serial1.write(data, length) == length;
    Serial1.flush();
    const auto matched = owner_->waitForUnicoreReply(reply, written);
    xSemaphoreGive(gnssSerialMutex());
    xSemaphoreGive(rtcmBufferMutex());
    if (!written)
        error = String("Unicore UART write failed: ") + reply.key.data();
    else if (!matched)
        error = String("Unicore response timeout: ") + reply.key.data();
    else if (reply.state != UnicoreReply::State::Ok)
        error = String("Unicore rejected command: ") + reply.line.data();
    else
    {
        owner_->handleUnicoreAck(reply, data, length);
        return true;
    }
    Serial.printf("[GNSS][UNICORE][ERROR] %s\n", error.c_str());
    return false;
}

bool BackendAgentWorkflowRuntime::writeGnssCommands(const GnssCmdBuilder::CommandList &commands)
{
    if (commands.empty())
        return false;
    for (const auto &command : commands)
    {
        if (uint32_t delayMs = 0; delayMarker(command.data(), command.size(), delayMs))
        {
            delay(delayMs);
            continue;
        }
        if (owner_->sensorType_ == "Unicorecomm")
        {
        if (String error; !owner_->writeUnicoreCommand(command.data(), command.size(), error))
                return false;
            continue;
        }
        if (!rtcmBufferMutex() || xSemaphoreTake(rtcmBufferMutex(), pdMS_TO_TICKS(MUTEX_TIMEOUT_MS)) != pdTRUE)
            return false;
        const auto written = Serial1.write(command.data(), command.size());
        Serial1.flush();
        xSemaphoreGive(rtcmBufferMutex());
        if (written != command.size())
            return false;
        delay(100);
    }
    return true;
}

bool BackendAgentWorkflowRuntime::exchangeUbloxRoverCommand(const GnssCmdBuilder::Command &command,
                                             const bool poll) const
{
    while (Serial1.available())
        Serial1.read();
    if (Serial1.write(command.data(), command.size()) != command.size())
        return false;
    Serial1.flush();
    UbxReply reply;
    const uint32_t started = millis();
    while (millis() - started < 1500UL)
    {
        while (Serial1.available())
        {
            if (!reply.feed(static_cast<uint8_t>(Serial1.read())))
                continue;
            if (poll && reply.frame[2] == 0x06 && reply.frame[3] == 0x71 && reply.length == 48)
            {
                const uint8_t mode = reply.frame[8];
                Serial.printf("[AUTO BASE] UBX-CFG-TMODE3 readback mode=%u (0=Rover)\n", mode);
                return mode == 0;
            }
            if (!poll && reply.length == 10 && reply.frame[2] == 0x05 && (reply.frame[3] == 0x00 || reply.frame[3] == 0x01) && reply.frame[6] == command[2] && reply.frame[7] == command[3])
            {
                Serial.printf("[AUTO BASE] UBX %02X/%02X: %s\n", command[2], command[3],
                              reply.frame[3] == 1 ? "ACK" : "NAK (chip tu choi lenh)");
                return reply.frame[3] == 1;
            }
        }
        vTaskDelay(pdMS_TO_TICKS(5));
    }
    Serial.printf("[AUTO BASE] UBX %02X/%02X: khong co %s tu chip\n",
                  command[2], command[3], poll ? "readback" : "ACK");
    return false;
}

bool BackendAgentWorkflowRuntime::waitForRoverGga(const uint32_t startedMs) const
{
    while (millis() - startedMs < 10000UL && !owner_->workflowCancelRequested_)
    {
        if (const auto snapshot = getGnssTelemetrySnapshot();
            snapshot.lastGgaMs != 0 && static_cast<int32_t>(snapshot.lastGgaMs - startedMs) > 0)
        {
            Serial.printf("[AUTO BASE] Rover da xac nhan, GGA UART: %s\n", snapshot.lastGga.data());
            return true;
        }
        vTaskDelay(pdMS_TO_TICKS(100));
    }
    Serial.println("[AUTO BASE] Rover mode confirmed; waiting for GNSS GGA position");
    return !owner_->workflowCancelRequested_;
}

bool BackendAgentWorkflowRuntime::configureUbloxRover() const
{
    if (!rtcmBufferMutex() || xSemaphoreTake(rtcmBufferMutex(), pdMS_TO_TICKS(MUTEX_TIMEOUT_MS)) != pdTRUE)
        return false;
    if (!gnssSerialMutex() || xSemaphoreTake(gnssSerialMutex(), pdMS_TO_TICKS(MUTEX_TIMEOUT_MS)) != pdTRUE)
    {
        xSemaphoreGive(rtcmBufferMutex());
        return false;
    }
    for (const auto &command : GnssCmdBuilder::buildRoverCommand(GnssCmdBuilder::GnssSensorType::Ublox))
    {
        // Unsupported optional port keys must not block legacy CFG commands.
        owner_->exchangeUbloxRoverCommand(command, false);
    }
    const auto roverConfirmed = owner_->exchangeUbloxRoverCommand(
        {0xB5, 0x62, 0x06, 0x71, 0, 0, 0x77, 0x6B}, true);
    xSemaphoreGive(gnssSerialMutex());
    xSemaphoreGive(rtcmBufferMutex());
    if (!roverConfirmed)
    {
        Serial.println("[AUTO BASE][ERROR] Chua xac nhan chip o Rover; dung truoc khi ket noi caster");
        return false;
    }
    return owner_->waitForRoverGga(millis());
}

bool BackendAgent::applyRoverMode()
{
    if (sensorType_ != "Ublox" && sensorType_ != "Unicorecomm")
        return false;
    Serial.printf("[AUTO BASE] Gui lenh Rover + GGA UART cho chip %s\n", sensorType_.c_str());
    if (sensorType_ == "Unicorecomm")
    {
        return writeGnssCommands(
            GnssCmdBuilder::buildRoverCommand(GnssCmdBuilder::GnssSensorType::Unicore));
    }
    return configureUbloxRover();
}

bool BackendAgentWorkflowRuntime::restoreWorkflowBase(JsonObjectConst base)
{
    using namespace GnssCmdBuilder;
    const auto fail = [&](const String &error)
    {
        owner_->baseStartupState_ = "error";
        owner_->baseStartupError_ = error;
        owner_->markStatusDirty();
        Serial.printf("[AUTO BASE][RESTORE][ERROR] %s\n", error.c_str());
        return false;
    };
    const String method = base["base_setup_method"] | String();
    JsonObjectConst coords = base["coords"].as<JsonObjectConst>();
    if (coords.isNull())
        coords = base;
    const double lat = coordinateNumber(coords["lat"]);
    const double lon = coordinateNumber(coords["lon"]);
    if (const double alt = coordinateNumber(coords["alt"]); (method.isEmpty() || method == "AUTO_CORS")
        && !std::isfinite(lat) && !std::isfinite(lon) && !std::isfinite(alt))
    {
        if (!owner_->applyRoverMode())
            return fail("cannot restore unconfigured receiver to Rover mode");
        owner_->baseStartupState_ = method == "AUTO_CORS" && base["auto_cors_source_mode"] == "nearest"
            ? "awaiting_auto_base" : "awaiting_configuration";
        owner_->baseStartupError_.clear();
        owner_->markStatusDirty();
        return true;
    }
    const auto chip = GnssCmdBuilder::sensorTypeFromString(owner_->sensorType_);
    StartupPosition expected;
    String error;
    if (method == "SURVEY_IN")
    {
        if (!owner_->restoreSurveyInBase(base, chip, error))
            return fail(error);
    }
    else
    {
        CommandList commands;
        if (!owner_->buildStartupCommands(base, chip, true, commands, expected, error))
            return fail(error);
        if (!owner_->writeGnssCommands(commands))
            return fail("receiver rejected Fixed LLA restore");
    }
    if (!owner_->refreshReceiverReadback(error)
        || !owner_->verifyStartupReadback(chip, method != "SURVEY_IN", expected, error))
        return fail(error);
    owner_->baseStartupState_ = "configured";
    owner_->baseStartupError_.clear();
    owner_->markStatusDirty();
    Serial.printf("[AUTO BASE][RESTORE] Previous %s mode confirmed\n", method.c_str());
    return true;
}

bool BackendAgentWorkflowRuntime::restoreSurveyInBase(JsonObjectConst base, GnssCmdBuilder::GnssSensorType chip, String &error)
{
    using namespace GnssCmdBuilder;
    const double duration = base["survey_in_duration"].isNull() ? 120 : coordinateNumber(base["survey_in_duration"]);
    const double accuracy = GnssCmdBuilder::BASE_ACCURACY_METERS;
    if (const double maxDuration = owner_->sensorType_ == "Unicorecomm" ? 3600 : 604800; !std::isfinite(duration) || duration < 1 || duration > maxDuration || std::floor(duration) != duration
        || !std::isfinite(accuracy) || accuracy < 0.001 || accuracy > 10000)
    {
        error = "invalid saved Survey-In parameters";
        return false;
    }
    GnssOptions options;
    options.ports = {"UART1"};
    const JsonObjectConst output = base["gnss_options"];
    options.outputMode = String(output["output_mode"] | "rtcm_only") == "rtcm_only"
        ? OutputMode::RtcmOnly : OutputMode::DiagnosticsRtcm;
    if (const String level = output["msm_level"].isNull() ? "both" : output["msm_level"].as<String>(); level == "7") options.msmLevel = MsmLevel::Msm7;
    else if (level == "4") options.msmLevel = MsmLevel::Msm4;
    else options.msmLevel = MsmLevel::Both;
    const JsonObjectConst systems = output["constellations"];
    options.gps = systems["gps"] | true;
    options.glo = systems["glo"] | true;
    options.gal = systems["gal"] | true;
    options.bds = systems["bds"] | true;
    options.qzss = systems["qzss"] | true;
    options.sbas = systems["sbas"] | true;
    if (!owner_->writeGnssCommands(buildBaseSurveyInCommand(static_cast<uint32_t>(duration), accuracy, chip, options)))
    {
        error = "receiver rejected Survey-In restore";
        return false;
    }
    owner_->surveyInResultPending_ = true;
    return true;
}

void BackendAgentWorkflowRuntime::runWorkflow()
{
    DynamicJsonDocument document(COMMAND_DOCUMENT_SIZE);
    if (deserializeJson(document, owner_->workflowPayload_) != DeserializationError::Ok || !document.is<JsonObject>())
    {
        owner_->setAgentState(owner_->normalAgentState());
        owner_->setWorkflowProgress("failed", 0, 4, R"({"reason":"invalid workflow payload"})");
        owner_->saveStatePreferences();
        return;
    }

    const JsonObject payload = document.as<JsonObject>();
    const auto kind = owner_->workflowKind_;
    if (kind == "auto_base")
    {
        owner_->runAutoBaseWorkflow(payload);
    }
    else if (kind == "reference_check")
    {
        owner_->runReferenceCheckWorkflow(payload);
    }
    else
    {
        owner_->setAgentState(owner_->normalAgentState());
        owner_->setWorkflowProgress("failed", 0, 4, R"({"reason":"unknown workflow"})");
        owner_->saveStatePreferences();
    }
}

bool BackendAgentAutoBase::prepareAutoBaseConfig(JsonObject payload, AutoBaseConfig &config) const
{
    config.host = payload["ip"] | String();
    config.host.trim();
    const int requestedPort = payload["port"] | 0;
    config.port = requestedPort > 0 && requestedPort <= 65535 ? static_cast<uint16_t>(requestedPort) : 0;
    config.username = payload["user"] | String();
    config.password = payload["password"] | String();
    config.mountpoint = payload["mountpoint"] | String();
    config.ntripVersion = static_cast<uint8_t>(payload["ntrip_version"] | 1);
    config.timeoutSeconds = constrain(
        static_cast<uint32_t>(payload["timeout"] | 3600UL), 30UL, 86400UL);
    config.fixedStreakRequired = static_cast<uint8_t>(constrain(
        static_cast<int>(payload["fixed_streak_seconds"] | 5), 1, 60));
    return !config.host.isEmpty() && !config.username.isEmpty() && !config.password.isEmpty()
        && !config.mountpoint.isEmpty() && config.port != 0;
}

bool BackendAgentAutoBase::startAutoBaseRover(const AutoBaseConfig &config, String &error,
                                      String *selectedMountpoint) const
{
    if (!tcpStreamMutex() || xSemaphoreTake(tcpStreamMutex(), pdMS_TO_TICKS(MUTEX_TIMEOUT_MS)) != pdTRUE)
    {
        error = "network transport is busy";
        return false;
    }
    stopNtrip();
    const NtripRoverOptions options{config.ntripVersion, selectedMountpoint,
                                    selectedMountpoint ? owner_->serialNumber_ : String()};
    const auto started = startNtripRover(config.host, config.port, config.username,
                                         config.password, config.mountpoint, options);
    if (!started)
        error = ntripRoverLastError();
    xSemaphoreGive(tcpStreamMutex());
    return started;
}

bool BackendAgentAutoBase::resolveAutoBaseLocation(double rawLatitude, double rawLongitude, double rawAltitude,
                                           JsonDocument &location, String &failureReason)
{
    if (!owner_->autoBaseLocationQueue_)
    {
        failureReason = "location reply queue could not be allocated";
        return false;
    }
    xQueueReset(owner_->autoBaseLocationQueue_);
    const String requestId = owner_->statusBootId_ + ":" + String(millis());
    StaticJsonDocument<384> requestDoc;
    JsonObject request = requestDoc.createNestedObject("location_request");
    request["request_id"] = requestId;
    std::array<char, 32> value{};
    snprintf(value.data(), value.size(), "%.17g", rawLatitude); request["lat"] = String(value.data());
    snprintf(value.data(), value.size(), "%.17g", rawLongitude); request["lon"] = String(value.data());
    snprintf(value.data(), value.size(), "%.17g", rawAltitude); request["alt"] = String(value.data());
    String requestJson;
    serializeJson(requestDoc, requestJson);
    owner_->setWorkflowProgress("resolving_location", 4, 4, requestJson);
    DynamicJsonDocument received(2048);
    AutoBaseLocationReply reply{};
    const uint32_t started = millis();
    bool located = false;
    while (!owner_->workflowCancelRequested_ && millis() - started < 30000UL)
    {
        if (xQueueReceive(owner_->autoBaseLocationQueue_, &reply, pdMS_TO_TICKS(50)) == pdTRUE
            && deserializeJson(received, static_cast<const char *>(reply.json.data())) == DeserializationError::Ok
            && acceptAutoBaseLocationReply(received.as<JsonObjectConst>(), requestId,
                                           rawLatitude, rawLongitude, rawAltitude, location))
        {
            located = true;
            break;
        }
    }
    if (!located || owner_->workflowCancelRequested_)
    {
        failureReason = owner_->workflowCancelRequested_ ? "cancelled by user" : "backend location ACK timed out or did not match sampled LLH";
        return false;
    }
    return true;
}

bool BackendAgentAutoBase::waitForAutoBaseFix(const uint32_t timeoutSeconds,
                                      const uint8_t fixedStreakRequired, bool &cancelled,
                                      String &failureReason, const String &sourceMountpoint)
{
    const uint32_t waitStartedMs = millis();
    uint32_t nextSecondMs = waitStartedMs;
    uint8_t fixedStreak = 0;
    while (millis() - waitStartedMs < timeoutSeconds * 1000UL)
    {
        if (owner_->workflowCancelRequested_)
        {
            cancelled = true;
            failureReason = "cancelled by user";
            return false;
        }
        if (owner_->loopNtripRoverLocked() == 504)
        {
            failureReason = ntripRoverLastError();
            return false;
        }
        if (const uint32_t now = millis(); static_cast<int32_t>(now - nextSecondMs) >= 0)
        {
            nextSecondMs = now + 1000UL;
            const GnssTelemetrySnapshot snapshot = getGnssTelemetrySnapshot();
            const auto usable = freshRtkSample(now, snapshot.lastGgaMs, snapshot.fixStatus.data());
            fixedStreak = usable ? static_cast<uint8_t>(fixedStreak + 1) : 0;
            const auto fixed = fixedStreak >= fixedStreakRequired;
            DynamicJsonDocument details(1024);
            details["source_mountpoint"] = sourceMountpoint;
            details["timeout"] = timeoutSeconds;
            details["elapsed"] = (now - waitStartedMs) / 1000UL;
            details["fix_status"] = snapshot.fixStatus.data();
            details["fixed_streak"] = fixedStreak;
            details["fixed_streak_required"] = fixedStreakRequired;
            String serialized;
            serializeJson(details, serialized);
            owner_->setWorkflowProgress("wait_fix", 2, 4, serialized);
            if (fixed)
                return true;
        }
        vTaskDelay(pdMS_TO_TICKS(100));
    }
    failureReason = "RTK fix timeout";
    return false;
}

bool BackendAgentAutoBase::collectAutoBaseSamples(const int configuredSamples,
                                          std::vector<double> &latitudes,
                                          std::vector<double> &longitudes,
                                          std::vector<double> &altitudes,
                                          bool &cancelled, String &failureReason,
                                          const String &sourceMountpoint)
{
    constexpr uint16_t samplesNeeded = 60;
    constexpr uint32_t averagingSeconds = 60;
    latitudes.reserve(samplesNeeded);
    longitudes.reserve(samplesNeeded);
    altitudes.reserve(samplesNeeded);
    const uint32_t averageStartedMs = millis();
    uint32_t lastSampleGgaMs = 0;
    uint32_t nextSecondMs = averageStartedMs;
    while (millis() - averageStartedMs < averagingSeconds * 1000UL && latitudes.size() < samplesNeeded)
    {
        if (owner_->workflowCancelRequested_)
        {
            cancelled = true;
            failureReason = "cancelled by user";
            return false;
        }
        if (owner_->loopNtripRoverLocked() == 504)
        {
            failureReason = ntripRoverLastError();
            return false;
        }
        if (const uint32_t now = millis(); static_cast<int32_t>(now - nextSecondMs) >= 0)
        {
            nextSecondMs = now + 1000UL;
            const GnssTelemetrySnapshot snapshot = getGnssTelemetrySnapshot();
            const auto usable = freshRtkSample(now, snapshot.lastGgaMs, snapshot.fixStatus.data());
            if (usable && snapshot.lastGgaMs != lastSampleGgaMs && std::isfinite(snapshot.latitude) && std::isfinite(snapshot.longitude) && std::isfinite(snapshot.altitude) && snapshot.latitude >= -90.0 && snapshot.latitude <= 90.0 && snapshot.longitude >= -180.0 && snapshot.longitude <= 180.0)
            {
                lastSampleGgaMs = snapshot.lastGgaMs;
                latitudes.push_back(snapshot.latitude);
                longitudes.push_back(snapshot.longitude);
                altitudes.push_back(snapshot.altitude);
            }
            DynamicJsonDocument details(1200);
            details["source_mountpoint"] = sourceMountpoint;
            details["samples_collected"] = latitudes.size();
            details["samples_target"] = samplesNeeded;
            details["averaging_seconds"] = averagingSeconds;
            details["elapsed"] = (now - averageStartedMs) / 1000UL;
            details["fix_status"] = snapshot.fixStatus.data();
            if (configuredSamples != samplesNeeded)
                details["requested_samples_overridden"] = configuredSamples;
            if (usable)
            {
                JsonObject latest = details.createNestedObject("latest_coord");
                latest["lat"] = snapshot.latitude;
                latest["lon"] = snapshot.longitude;
                latest["alt"] = snapshot.altitude;
            }
            String serialized;
            serializeJson(details, serialized);
            owner_->setWorkflowProgress("averaging", 3, 4, serialized);
        }
        vTaskDelay(pdMS_TO_TICKS(100));
    }
    if (latitudes.size() < 15)
    {
        failureReason = "insufficient valid RTK samples";
        return false;
    }
    return true;
}

String BackendAgentAutoBase::buildAutoBaseResult(const AutoBaseResultInput &input, JsonObjectConst report) const
{
    const String mountpoint = report["source"]["mountpoint"] | String();
    String serialized;
    {
        DynamicJsonDocument completed(AUTO_BASE_RESULT_SIZE);
        completed["averaged_coord"]["lat"] = input.finalLatitude;
        completed["averaged_coord"]["lon"] = input.finalLongitude;
        completed["averaged_coord"]["alt"] = input.finalAltitude;
        completed["raw_itrf_coord"]["lat"] = input.rawLatitude;
        completed["raw_itrf_coord"]["lon"] = input.rawLongitude;
        completed["raw_itrf_coord"]["alt"] = input.rawAltitude;
        if (report["output_coord"].is<JsonObjectConst>())
            completed["averaged_coord"].set(report["output_coord"]);
        completed["raw_coord"].set(report["input_coord"]);
        completed["calculated_coord"].set(report["calculated_coord"]);
        completed["sample_count"] = input.sampleCount;
        completed["fixed_samples_only"] = true;
        completed["transform_applied"] = input.transformed;
        completed["configured_ntrip_restarted"] = input.transportRestored;
        completed["projection_source"] = input.projectionSource ? input.projectionSource : "";
        completed["province_code"] = input.provinceCode ? input.provinceCode : "";
        completed["province_name"] = input.provinceName ? input.provinceName : "";
        completed["central_meridian_deg"] = input.centralMeridianDeg;
        completed["k0"] = input.scale;
        completed["conversion_report"].set(report);
        if (completed.overflowed())
            return String();
        serializeJson(completed, serialized);
    }
    DynamicJsonDocument checked(AUTO_BASE_RESULT_SIZE);
    DynamicJsonDocument progress(PROGRESS_DOCUMENT_SIZE);
    if (deserializeJson(checked, serialized) != DeserializationError::Ok)
        return String();
    checked["source_mountpoint"] = mountpoint;
    checked["auto_applied"] = true;
    checked["receiver_write_completed"] = true;
    progress["phase"] = String("ready_for_review");
    progress["step"] = 4;
    progress["total_steps"] = 4;
    progress["updated_at"] = 0;
    for (JsonPairConst pair : checked.as<JsonObjectConst>())
        progress[String(pair.key().c_str())] = pair.value();
    if (checked.overflowed() || progress.overflowed())
        return String();
    return serialized;
}

bool BackendAgentAutoBase::completeAutoBaseSetup(
    JsonObject payload, const std::vector<double> &latitudes,
    const std::vector<double> &longitudes, const std::vector<double> &altitudes,
    String &resultJson, String &failureReason, const String &sourceMountpoint)
{
    auto rawLatitude = 0.0;
    auto rawLongitude = 0.0;
    auto rawAltitude = 0.0;
    for (size_t index = 0; index < latitudes.size(); ++index)
    {
        rawLatitude += latitudes[index];
        rawLongitude += longitudes[index];
        rawAltitude += altitudes[index];
    }
    rawLatitude /= latitudes.size();
    rawLongitude /= longitudes.size();
    rawAltitude /= altitudes.size();

    double centralMeridianDeg = 0.0;
    double scale = 0.0;
    String provinceName;
    String provinceCode;
    String host = payload["ip"] | String();
    host.trim();
    const bool vngeonet = strcasecmp(host.c_str(), "vngeonet.vn") == 0
        || strcasecmp(host.c_str(), "vngeonet.vn.") == 0 || host == (String("14.238.1.") + "125");
    const bool requestedTransform = vngeonet && jsonBool(payload, "enable_itrf_vn2000_transform", true);
    const char *projectionSource = "not_used";
    bool transformed = false;
    Vn2000Datum datum;
    DynamicJsonDocument location(2048);
    double projectedHeight = rawAltitude;
    ProjectedPosition result{rawLatitude, rawLongitude, rawAltitude};
    if (tcpStreamMutex() && xSemaphoreTake(tcpStreamMutex(), pdMS_TO_TICKS(MUTEX_TIMEOUT_MS * 4)) == pdTRUE)
    {
        datum = ntripRoverDatum();
        stopNtripRover();
        xSemaphoreGive(tcpStreamMutex());
    }
    else
    {
        failureReason = "cannot acquire rover transport for datum readback";
        return false;
    }
    if (owner_->workflowCancelRequested_)
    {
        failureReason = "cancelled by user";
        return false;
    }
    if (requestedTransform)
    {
        if (!owner_->transformAutoBasePosition(payload, datum, location, result, projectedHeight,
                                       projectionSource, failureReason))
            return false;
        if (std::strcmp(projectionSource, "server_catalog") == 0)
        {
            provinceCode = location["province_code"] | String();
            provinceName = location["province_name"] | String();
        }
        centralMeridianDeg = datum.projection.centralMeridianDeg;
        scale = datum.projection.scale;
        transformed = true;
    }
    if (!std::isfinite(result.latitude) || !std::isfinite(result.longitude) || !std::isfinite(result.altitude)
        || std::abs(result.latitude) > 90.0 || std::abs(result.longitude) > 180.0
        || result.altitude < -12000.0 || result.altitude > 100000.0)
    {
        failureReason = "Auto Base result coordinates are invalid";
        return false;
    }
    DynamicJsonDocument report(CONFIG_DOCUMENT_SIZE);
    const auto numberText = [](double number)
    {
        std::array<char, 32> text{};
        snprintf(text.data(), text.size(), "%.17g", number);
        return String(text.data());
    };
    owner_->appendAutoBaseReport(report, payload, result, rawLatitude, rawLongitude,
                         rawAltitude, sourceMountpoint);
    report["input_reference"] = "receiver_reported";
    report["output_reference"] = transformed ? "local_llh" : "receiver_reported";
    report["altitude_reference"] = "ELLIPSOID";
    report["transform_requested"] = requestedTransform;
    report["transform_applied"] = transformed;
    report["receiver_write_completed"] = false;
    report["auto_applied"] = false;
    report["reason"] = transformed ? "applied" : "disabled";
    report["sample_count"] = latitudes.size();
    report["processor"] = "esp32";
    report["province_code"] = provinceCode;
    report["province_name"] = provinceName;
    report["location"].set(location.as<JsonObjectConst>());
    report["projection_source"] = projectionSource;
    report["central_meridian_deg"] = numberText(centralMeridianDeg);
    report["k0"] = numberText(scale);
    appendAutoBaseDatumReport(report, datum, result.northing, result.easting,
                              projectedHeight, vngeonet, transformed);
    if (report.overflowed())
    {
        failureReason = "Auto Base report exceeds memory capacity";
        return false;
    }
    AutoBaseResultInput resultInput{
        result.latitude, result.longitude, result.altitude, rawLatitude, rawLongitude, rawAltitude,
        transformed, false, latitudes.size(), projectionSource,
        provinceCode.c_str(), provinceName.c_str(), centralMeridianDeg, scale};
    resultJson = owner_->buildAutoBaseResult(resultInput, report.as<JsonObjectConst>());
    if (resultJson.isEmpty())
    {
        failureReason = "Auto Base result exceeds memory capacity";
        return false;
    }
    if (owner_->workflowCancelRequested_)
    {
        failureReason = "cancelled by user";
        return false;
    }
    if (!(payload["auto_apply"] | false))
        return true;
    report["receiver_write_completed"] = true;
    report["auto_applied"] = true;
    if (report.overflowed())
    {
        failureReason = "Auto Base report exceeds memory capacity";
        return false;
    }
    resultInput.transportRestored = true;
    resultJson = owner_->buildAutoBaseResult(resultInput, report.as<JsonObjectConst>());
    if (resultJson.isEmpty())
    {
        failureReason = "cannot allocate Auto Base result";
        return false;
    }

    return owner_->applyAutoBasePosition(report, result, latitudes.size(), projectionSource,
                                 provinceCode, provinceName, failureReason);
}

void BackendAgentAutoBase::appendAutoBaseReport(JsonDocument &report, JsonObject payload,
                                        const ProjectedPosition &result, double rawLatitude,
                                        double rawLongitude, double rawAltitude,
                                        const String &sourceMountpoint) const
{
    const auto numberText = [](double number)
    {
        std::array<char, 32> text{};
        snprintf(text.data(), text.size(), "%.17g", number);
        return String(text.data());
    };
    report["version"] = 1;
    report["input_coord"]["lat"] = numberText(rawLatitude);
    report["input_coord"]["lon"] = numberText(rawLongitude);
    report["input_coord"]["alt"] = numberText(rawAltitude);
    report["calculated_coord"]["lat"] = numberText(result.latitude);
    report["calculated_coord"]["lon"] = numberText(result.longitude);
    report["calculated_coord"]["alt"] = numberText(result.altitude);
    const auto receiverCoordinate = [&](double value, bool altitude)
    {
        if (owner_->sensorType_ == "Ublox")
        {
            const double coordinateScale = altitude ? 100.0 : 10000000.0;
            const auto units = UbloxCommands::fixedCoordinateUnits(value, coordinateScale);
            return String(static_cast<double>(units) / (coordinateScale * 100.0), altitude ? 4 : 9);
        }
        if (altitude)
            return String(value, 4);
        double scaled = value * 1e10;
        if (const double integer = std::round(scaled); std::abs(scaled - integer) <= 4 * std::numeric_limits<double>::epsilon() * std::fmax(1.0, std::abs(scaled)))
            scaled = integer;
        return String(std::trunc(scaled) / 1e10, 10);
    };
    report["output_coord"]["lat"] = receiverCoordinate(result.latitude, false);
    report["output_coord"]["lon"] = receiverCoordinate(result.longitude, false);
    report["output_coord"]["alt"] = receiverCoordinate(result.altitude, true);
    String host = payload["ip"] | String();
    host.trim();
    report["source"]["host"] = host;
    report["source"]["port"] = payload["port"];
    report["source"]["mountpoint"] = sourceMountpoint;
    if (!String(payload["source_name"] | "").isEmpty()) report["source"]["station_name"] = payload["source_name"];
    if (!String(payload["source_serial"] | "").isEmpty()) report["source"]["station_serial"] = payload["source_serial"];
    if (!payload["source_distance_m"].isNull()) report["source"]["distance_m"] = payload["source_distance_m"];
    if (payload["source_mode"] == "nearest")
        report["source"]["requested_mountpoint"] = payload["mountpoint"];
}

bool BackendAgentAutoBase::applyAutoBasePosition(JsonDocument &report, const ProjectedPosition &result,
                                         size_t sampleCount, const char *projectionSource,
                                         const String &provinceCode, const String &provinceName,
                                         String &failureReason)
{
    const bool transformed = report["transform_applied"] | false;
    const double centralMeridianDeg = coordinateNumber(report["central_meridian_deg"]);
    const double scale = coordinateNumber(report["k0"]);
    owner_->setAgentState("auto_setup_base");
    DynamicJsonDocument baseProgress(2048);
    baseProgress["averaged_coord"]["lat"] = result.latitude;
    baseProgress["averaged_coord"]["lon"] = result.longitude;
    baseProgress["averaged_coord"]["alt"] = result.altitude;
    baseProgress["sample_count"] = sampleCount;
    baseProgress["transform_applied"] = transformed;
    baseProgress["projection_source"] = projectionSource;
    baseProgress["province_code"] = provinceCode;
    baseProgress["province_name"] = provinceName;
    baseProgress["central_meridian_deg"] = centralMeridianDeg;
    baseProgress["k0"] = scale;
    String baseProgressJson;
    serializeJson(baseProgress, baseProgressJson);
    owner_->setWorkflowProgress("set_base", 4, 4, baseProgressJson);

    DynamicJsonDocument baseConfig(CONFIG_DOCUMENT_SIZE);
    if (deserializeJson(baseConfig, owner_->baseConfig_) != DeserializationError::Ok || !baseConfig.is<JsonObject>())
    {
        failureReason = "cannot read previous Base configuration";
        return false;
    }
    bool removedOldData = false;
    for (const char *key : {"auto_base_previous_config", "coords", "auto_base_raw_itrf_llh", "conversion_report"})
    {
        if (baseConfig.containsKey(key))
        {
            baseConfig.remove(key);
            removedOldData = true;
        }
    }
    if (removedOldData && !baseConfig.garbageCollect())
    {
        failureReason = "cannot allocate Auto Base configuration";
        return false;
    }
    JsonObject coordinates = baseConfig.createNestedObject("coords");
    coordinates["lat"] = report["output_coord"]["lat"];
    coordinates["lon"] = report["output_coord"]["lon"];
    coordinates["alt"] = report["output_coord"]["alt"];
    coordinates["accuracy"] = GnssCmdBuilder::BASE_ACCURACY_METERS;
    coordinates["altitude_reference"] = "ELLIPSOID";
    baseConfig["altitude_reference"] = "ELLIPSOID";
    baseConfig["accuracy"] = GnssCmdBuilder::BASE_ACCURACY_METERS;
    if (!baseConfig["survey_in_accuracy"].isUnbound())
        baseConfig["survey_in_accuracy"] = GnssCmdBuilder::BASE_ACCURACY_METERS;
    baseConfig["base_setup_method"] = "FIXED_LLA";
    baseConfig["auto_cors_source_mode"] = "nearest";
    baseConfig["coordinate_source"] = "AUTO_CORS";
    baseConfig["mode"] = "BASE";
    if (!baseConfig["gnss_options"].is<JsonObject>())
        baseConfig.createNestedObject("gnss_options");
    JsonObject options = baseConfig["gnss_options"].as<JsonObject>();
    options["output_mode"] = "rtcm_only";
    if (options["msm_level"].isNull())
        options["msm_level"] = "4";
    if (!options["constellations"].is<JsonObject>())
        options.createNestedObject("constellations");
    JsonObject constellations = options["constellations"].as<JsonObject>();
    if (constellations["qzss"].isNull())
        constellations["qzss"] = false;
    if (constellations["sbas"].isNull())
        constellations["sbas"] = false;
    baseConfig["auto_configured"] = true;
    baseConfig["fixed_samples_only"] = true;
    baseConfig["itrf_vn2000_transform_applied"] = transformed;
    baseConfig["central_meridian_deg"] = centralMeridianDeg;
    baseConfig["k0"] = scale;
    baseConfig["projection_source"] = projectionSource;
    baseConfig["province_code"] = provinceCode;
    baseConfig["province_name"] = provinceName;
    baseConfig["vn2000_northing"] = result.northing;
    baseConfig["vn2000_easting"] = result.easting;
    JsonObject raw = baseConfig.createNestedObject("auto_base_raw_itrf_llh");
    raw["lat"] = report["input_coord"]["lat"];
    raw["lon"] = report["input_coord"]["lon"];
    raw["alt"] = report["input_coord"]["alt"];
    baseConfig["conversion_report"].set(report.as<JsonObjectConst>());
    if (baseConfig.overflowed())
    {
        failureReason = "Auto Base configuration exceeds memory capacity";
        return false;
    }
    if (!owner_->stopNtripRoverLocked())
    {
        failureReason = "cannot acquire transport lock to stop CORS rover session";
        return false;
    }
    if (!owner_->restoreWorkflowBase(baseConfig.as<JsonObjectConst>()))
    {
        failureReason = "receiver did not confirm automatically measured Fixed LLA";
        return false;
    }

    baseConfig["conversion_report"]["receiver_write_completed"] = true;
    baseConfig["conversion_report"]["auto_applied"] = true;
    const String previousConfig = owner_->baseConfig_;
    owner_->baseConfig_.clear();
    serializeJson(baseConfig, owner_->baseConfig_);
    if (!owner_->saveStatePreferences())
    {
        owner_->baseConfig_ = previousConfig;
        failureReason = "could not save automatically applied Fixed LLA";
        return false;
    }
    if (const auto transportRestored = owner_->restartConfiguredNtrip(); !transportRestored)
    {
        owner_->baseConfig_ = previousConfig;
        failureReason = owner_->saveStatePreferences()
            ? "could not restore configured NTRIP after applying Fixed LLA"
            : "could not save previous Base configuration after NTRIP restore failed";
        return false;
    }
    owner_->publishConfigState("base_config_state");
    owner_->setAgentState(owner_->normalAgentState());
    Serial.printf("[AUTO BASE] KET QUA: THANH CONG; samples=%u; lat=%.10f; lon=%.10f; alt=%.4f\n",
                  static_cast<unsigned>(sampleCount), result.latitude, result.longitude,
                  result.altitude);
    return true;
}

bool BackendAgentAutoBase::transformAutoBasePosition(JsonObject payload, Vn2000Datum &datum,
                                              JsonDocument &location, ProjectedPosition &result,
                                              double &projectedHeight, const char *&projectionSource,
                                              String &failureReason)
{
    if (!datum.messages.has1021)
    {
        failureReason = "missing RTCM 1021 from this CORS session";
        return false;
    }
    if (datum.messages.has1025)
        projectionSource = "rtcm1025";
    else if (!payload["l0_deg"].isNull() && !payload["k0"].isNull())
    {
        datum.projection.centralMeridianDeg = coordinateNumber(payload["l0_deg"]);
        datum.projection.scale = coordinateNumber(payload["k0"]);
        projectionSource = "manual";
    }
    else
    {
        if (!owner_->resolveAutoBaseLocation(result.latitude, result.longitude, result.altitude, location, failureReason))
            return false;
        datum.projection.centralMeridianDeg = coordinateNumber(location["l0_deg"]);
        datum.projection.scale = coordinateNumber(location["k0"]);
        if (!std::isfinite(datum.projection.centralMeridianDeg) || !std::isfinite(datum.projection.scale))
        {
            failureReason = "province projection unresolved; RTCM 1025 or a unique server region is required";
            return false;
        }
        projectionSource = "server_catalog";
    }
    datum.residuals.resN = payload["resN"].isNull() ? 0 : coordinateNumber(payload["resN"]);
    datum.residuals.resE = payload["resE"].isNull() ? 0 : coordinateNumber(payload["resE"]);
    datum.residuals.resHS = payload["resHS"].isNull() ? 0 : coordinateNumber(payload["resHS"]);
    if (!std::isfinite(datum.residuals.resN) || !std::isfinite(datum.residuals.resE) || !std::isfinite(datum.residuals.resHS))
    {
        failureReason = "invalid CORS shift";
        return false;
    }
    Vn2000Result converted;
    if (!transformVn2000(result.latitude, result.longitude, result.altitude, datum, converted))
    {
        failureReason = "VN2000 conversion failed; no candidate coordinates were installed";
        return false;
    }
    result = {converted.latitude, converted.longitude, converted.altitude, converted.north, converted.east};
    projectedHeight = converted.h;
    return true;
}

namespace
{
    bool missingAutoNearestPosition(JsonObjectConst base)
    {
        if (base["base_setup_method"] != "AUTO_CORS" || base["auto_cors_source_mode"] != "nearest")
            return false;
        JsonObjectConst coords = base["coords"].as<JsonObjectConst>();
        if (coords.isNull())
            coords = base;
        return !std::isfinite(coordinateNumber(coords["lat"]))
            || !std::isfinite(coordinateNumber(coords["lon"]))
            || !std::isfinite(coordinateNumber(coords["alt"]));
    }

    uint32_t autoBaseWaitFixTimeout(JsonObjectConst payload, bool autoNearest, uint32_t timeoutSeconds)
    {
        return (autoNearest && !payload.containsKey("timeout")) ? 180UL : timeoutSeconds;
    }

    bool canFallbackNoNearbyStation(bool autoNearest, const String &failureReason, bool cancelRequested)
    {
        return autoNearest && !cancelRequested && failureReason == "ERROR - NO STATION WITHIN 20 KM";
    }

    bool canFallbackAutoNearestTimeout(JsonObjectConst payload, bool autoNearest,
                                       const String &failureReason, bool cancelled, bool cancelRequested)
    {
        if (!autoNearest || cancelled || cancelRequested || failureReason != "RTK fix timeout")
            return false;
        return !payload.containsKey("timeout") || payload["timeout"].as<uint32_t>() >= 180UL;
    }

    void annotateAutoBaseResult(String &resultJson, const String &sourceMountpoint,
                                bool autoApply, size_t capacity)
    {
        DynamicJsonDocument result(capacity);
        if (deserializeJson(result, resultJson) != DeserializationError::Ok)
            return;
        result["source_mountpoint"] = sourceMountpoint;
        result["auto_applied"] = autoApply;
        result["receiver_write_completed"] = autoApply;
        result["configured_ntrip_restarted"] = true;
        resultJson.clear();
        serializeJson(result, resultJson);
    }

    const char *autoBaseDonePhase(bool autoApply)
    {
        return autoApply ? "completed" : "ready_for_review";
    }
} // namespace

void BackendAgentAutoBase::finishAutoBaseWorkflow(JsonDocument &previousBase, bool hasSavedPrevious,
                                          const String &selectedMountpoint, bool success,
                                          bool cancelled, const String &reason)
{
    const bool roverStopped = owner_->stopNtripRoverLocked();
    const bool baseRestored = roverStopped && owner_->restoreWorkflowBase(previousBase.as<JsonObjectConst>());
    const bool transportRestored = baseRestored && owner_->restartConfiguredNtrip();
    bool cleanupSucceeded = baseRestored && transportRestored;
    if (cleanupSucceeded && hasSavedPrevious)
    {
        const String pendingConfig = owner_->baseConfig_;
        owner_->baseConfig_.clear();
        serializeJson(previousBase, owner_->baseConfig_);
        if (owner_->saveStatePreferences())
            owner_->publishConfigState("base_config_state");
        else
        {
            owner_->baseConfig_ = pendingConfig;
            cleanupSucceeded = false;
        }
    }
    if (cancelled && cleanupSucceeded && missingAutoNearestPosition(previousBase.as<JsonObjectConst>()))
    {
        owner_->baseStartupState_ = "awaiting_configuration";
        owner_->markStatusDirty();
    }
    owner_->setAgentState(owner_->normalAgentState());
    DynamicJsonDocument details(1024);
    if (!selectedMountpoint.isEmpty())
        details["source_mountpoint"] = selectedMountpoint;
    if (!reason.isEmpty())
        details["reason"] = reason;
    if (!cleanupSucceeded)
        details["cleanup_error"] = "could not safely restore base/NTRIP state";
    String serialized;
    serializeJson(details, serialized);
    const char *unfinishedStage = cancelled && cleanupSucceeded ? "stopped" : "failed";
    const char *unfinishedResult = cancelled && cleanupSucceeded ? "DA DUNG" : "THAT BAI";
    owner_->setWorkflowProgress(success && cleanupSucceeded ? "completed" : unfinishedStage, success && cleanupSucceeded ? 4 : 2, 4, serialized);
    Serial.printf("[AUTO BASE] KET QUA: %s; %s\n", success && cleanupSucceeded ? "THANH CONG" : unfinishedResult, reason.c_str());
    owner_->saveStatePreferences();
}

bool BackendAgentAutoBase::startSurveyInFallback(JsonObject payload, JsonDocument &previousBase,
                                         const String &startedBootId, const String &startedRequestId,
                                         String &failureReason)
{
    const char *reason = payload["fallback_reason"] | "no_fixed_station_within_20_km";
    Serial.printf("[AUTO BASE][FALLBACK] Starting Survey-In (%s).\n", reason);
    DynamicJsonDocument survey(CONFIG_DOCUMENT_SIZE);
    survey.set(previousBase.as<JsonObjectConst>());
    survey["base_setup_method"] = "SURVEY_IN";
    survey["accuracy"] = GnssCmdBuilder::BASE_ACCURACY_METERS;
    survey["survey_in_accuracy"] = GnssCmdBuilder::BASE_ACCURACY_METERS;
    if (survey["survey_in_duration"].isNull())
        survey["survey_in_duration"] = 120;
    survey.remove("coords");
    survey.remove("coordinate_source");
    survey.remove("conversion_report");
    survey.remove("auto_base_started_boot_id");
    survey.remove("auto_base_started_request_id");
    if (payload["startup_auto"] == true && !startedBootId.isEmpty())
    {
        survey["auto_base_started_boot_id"] = startedBootId;
        survey["auto_base_started_request_id"] = startedRequestId;
    }
    if (survey.overflowed())
    {
        failureReason = "Survey-In fallback configuration exceeds memory capacity";
        return false;
    }
    if (!owner_->restoreWorkflowBase(survey.as<JsonObjectConst>()) || !owner_->restartConfiguredNtrip())
    {
        failureReason = "cannot start Survey-In fallback";
        return false;
    }
    const String oldConfig = owner_->baseConfig_;
    owner_->baseConfig_.clear();
    serializeJson(survey, owner_->baseConfig_);
    if (!owner_->saveStatePreferences())
    {
        owner_->baseConfig_ = oldConfig;
        failureReason = "cannot save Survey-In fallback";
        return false;
    }
    owner_->setAgentState(owner_->normalAgentState());
    DynamicJsonDocument details(256);
    details["mode"] = "survey_in";
    details["auto_applied"] = true;
    details["receiver_write_completed"] = true;
    details["reason"] = reason;
    String serialized;
    serializeJson(details, serialized);
    owner_->setWorkflowProgress("completed", 4, 4, serialized);
    owner_->saveStatePreferences();
    owner_->publishConfigState("base_config_state");
    Serial.printf("[AUTO BASE][SURVEY-IN] Started; target=%lu seconds; RTCM SOURCE restored.\n",
                  static_cast<unsigned long>(owner_->surveyInTargetSeconds_));
    return true;
}

bool BackendAgentAutoBase::waitForAutoNearestPosition(uint32_t timeoutSeconds) const
{
    const uint32_t started = millis();
    bool hasPosition = false;
    while (!owner_->workflowCancelRequested_ && millis() - started < timeoutSeconds * 1000UL)
    {
        if (const auto position = getGnssTelemetrySnapshot();
            position.lastGgaMs != 0 && millis() - position.lastGgaMs < 3000UL
            && std::isfinite(position.latitude) && std::abs(position.latitude) <= 90
            && std::isfinite(position.longitude) && std::abs(position.longitude) <= 180
            && (position.latitude != 0 || position.longitude != 0))
        {
            hasPosition = true;
            break;
        }
        vTaskDelay(pdMS_TO_TICKS(100));
    }
    return hasPosition && !owner_->workflowCancelRequested_;
}

bool BackendAgentAutoBase::prepareAutoBaseSnapshot(JsonDocument &previousBase) const
{
    const JsonObjectConst savedPrevious = previousBase["auto_base_previous_config"].as<JsonObjectConst>();
    const bool hasSavedPrevious = !savedPrevious.isNull();
    if (hasSavedPrevious)
    {
        DynamicJsonDocument snapshot(CONFIG_DOCUMENT_SIZE);
        snapshot.set(savedPrevious);
        previousBase.set(snapshot.as<JsonObjectConst>());
    }
    // Startup may use a different duration from the saved UI preference.
    if (previousBase.size() == 0 && owner_->surveyInTargetSeconds_ > 0)
        previousBase["base_setup_method"] = "SURVEY_IN";
    if (previousBase["base_setup_method"] == "SURVEY_IN" && owner_->surveyInTargetSeconds_ > 0)
        previousBase["survey_in_duration"] = owner_->surveyInTargetSeconds_;
    return hasSavedPrevious;
}

bool BackendAgentAutoBase::restoreAutoBaseAfterReview(JsonDocument &previousBase)
{
    if (const bool stopped = owner_->stopNtripRoverLocked();
        !stopped || !owner_->restoreWorkflowBase(previousBase.as<JsonObjectConst>()) || !owner_->restartConfiguredNtrip())
        return false;
    owner_->setAgentState(owner_->normalAgentState());
    return true;
}

bool BackendAgentAutoBase::runAutoBaseWorkflow(JsonObject payload)
{
    AutoBaseConfig config;
    if (!owner_->prepareAutoBaseConfig(payload, config))
    {
        owner_->setAgentState(owner_->normalAgentState());
        owner_->setWorkflowProgress("failed", 0, 4, R"({"reason":"missing or invalid CORS connection fields"})");
        owner_->saveStatePreferences();
        return false;
    }

    const bool autoNearest = payload["source_mode"] == "nearest";
    String selectedMountpoint;
    DynamicJsonDocument previousBase(CONFIG_DOCUMENT_SIZE);
    deserializeJson(previousBase, owner_->baseConfig_);
    const String startedBootId = previousBase["auto_base_started_boot_id"] | String();
    const String startedRequestId = previousBase["auto_base_started_request_id"] | String();
    const bool hasSavedPrevious = owner_->prepareAutoBaseSnapshot(previousBase);

    auto finish = [&](bool success, bool cancelled, const String &reason)
    {
        owner_->finishAutoBaseWorkflow(previousBase, hasSavedPrevious, selectedMountpoint, success, cancelled, reason);
    };
    auto fallbackToSurvey = [&](bool timeout, String &reason)
    {
        if (timeout)
        {
            Serial.println("[AUTO BASE][FALLBACK] AutoNearest khong the RTK Fix trong 180s; tu dong fallback sang Survey-In.");
            owner_->stopNtripRoverLocked();
            payload["fallback_reason"] = "autonearest_rtk_fix_timeout";
        }
        if (owner_->startSurveyInFallback(payload, previousBase, startedBootId, startedRequestId, reason))
            return true;
        finish(false, false, reason);
        return false;
    };

    owner_->setAgentState("auto_setup_rover");
    owner_->setWorkflowProgress("set_rover", 1, 4);
    if (!owner_->applyRoverMode())
    {
        finish(false, false, "cannot configure GNSS rover mode");
        return false;
    }

    if (autoNearest)
    {
        owner_->setWorkflowProgress("wait_gga", 1, 4);
        if (!owner_->waitForAutoNearestPosition(config.timeoutSeconds))
        {
            finish(false, owner_->workflowCancelRequested_, "no valid GGA position for AutoNearest");
            return false;
        }
    }

    owner_->setWorkflowProgress("connect_caster", 1, 4);
    String failureReason;
    Serial.printf("[AUTO BASE][CASTER] Connecting %s:%u/%s; AutoNearest=%s.\n",
                  config.host.c_str(), static_cast<unsigned>(config.port), config.mountpoint.c_str(), autoNearest ? "YES" : "NO");
    if (!owner_->startAutoBaseRover(config, failureReason,
                            autoNearest ? &selectedMountpoint : nullptr))
    {
        Serial.printf("[AUTO BASE][CASTER][FAILED] %s\n", failureReason.c_str());
        if (canFallbackNoNearbyStation(autoNearest, failureReason, owner_->workflowCancelRequested_))
            return fallbackToSurvey(false, failureReason);
        finish(false, owner_->workflowCancelRequested_, failureReason);
        return false;
    }
    const String sourceMountpoint = autoNearest ? selectedMountpoint : config.mountpoint;

    owner_->setAgentState("auto_setup_wait_fix");
    owner_->setWorkflowProgress("wait_fix", 2, 4);
    auto cancelled = false;
    if (const uint32_t waitFixTimeout = autoBaseWaitFixTimeout(payload, autoNearest, config.timeoutSeconds);
        !owner_->waitForAutoBaseFix(waitFixTimeout, config.fixedStreakRequired, cancelled, failureReason, sourceMountpoint))
    {
        if (canFallbackAutoNearestTimeout(payload, autoNearest, failureReason, cancelled, owner_->workflowCancelRequested_))
            return fallbackToSurvey(true, failureReason);
        finish(false, cancelled, failureReason);
        return false;
    }

    owner_->setAgentState("auto_setup_averaging");
    const auto configuredSamples = payload["samples"] | 60;
    owner_->setWorkflowProgress("averaging", 3, 4);
    std::vector<double> latitudes;
    std::vector<double> longitudes;
    std::vector<double> altitudes;
    if (!owner_->collectAutoBaseSamples(configuredSamples, latitudes, longitudes, altitudes,
                                cancelled, failureReason, sourceMountpoint))
    {
        finish(false, cancelled, failureReason);
        return false;
    }

    String resultJson;
    if (!owner_->completeAutoBaseSetup(payload, latitudes, longitudes, altitudes,
                               resultJson, failureReason, sourceMountpoint))
    {
        finish(false, owner_->workflowCancelRequested_, failureReason);
        return false;
    }
    const bool autoApply = payload["auto_apply"] | false;
    if (!autoApply && !owner_->restoreAutoBaseAfterReview(previousBase))
    {
        finish(false, false, "cannot restore previous Base/NTRIP state after sampling");
        return false;
    }
    annotateAutoBaseResult(resultJson, sourceMountpoint, autoApply, AUTO_BASE_RESULT_SIZE);
    owner_->setWorkflowProgress(autoBaseDonePhase(autoApply), 4, 4, resultJson);
    owner_->saveStatePreferences();
    return true;
}

bool BackendAgentReferenceCheck::prepareReferenceCheckConfig(JsonObject payload, ReferenceCheckConfig &config)
{
    config.reference = payload["reference_coords"].as<JsonObject>();
    DynamicJsonDocument storedBase(CONFIG_DOCUMENT_SIZE);
    const auto baseParsed = deserializeJson(storedBase, owner_->baseConfig_) == DeserializationError::Ok && storedBase.is<JsonObject>();
    JsonObject storedBaseObject = storedBase.as<JsonObject>();
    JsonObject storedCoordinates = storedBaseObject["coords"].as<JsonObject>();
    if (storedCoordinates.isNull())
        storedCoordinates = storedBaseObject;

    config.referenceLatitude = coordinateNumber(config.reference["lat"]);
    config.referenceLongitude = coordinateNumber(config.reference["lon"]);
    config.referenceAltitude = coordinateNumber(config.reference["alt"]);
    config.restoreLatitude = coordinateNumber(storedCoordinates["lat"]);
    config.restoreLongitude = coordinateNumber(storedCoordinates["lon"]);
    config.restoreAltitude = coordinateNumber(storedCoordinates["alt"]);
    config.host = payload["ip"] | String();
    config.host.trim();
    const int requestedPort = payload["port"] | 0;
    config.port = requestedPort > 0 && requestedPort <= 65535 ? static_cast<uint16_t>(requestedPort) : 0;
    config.username = payload["user"] | String();
    config.password = payload["password"] | String();
    config.mountpoint = payload["mountpoint"] | String();
    config.timeoutSeconds = constrain(
        static_cast<uint32_t>(payload["timeout"] | 300UL), 30UL, 86400UL);
    config.requestedSamples = static_cast<uint16_t>(constrain(
        static_cast<int>(payload["samples"] | 60), 5, 120));

    const bool savedSurvey = storedBaseObject["base_setup_method"] == "SURVEY_IN";
    const double savedDuration = storedBaseObject["survey_in_duration"].isNull()
        ? 120 : coordinateNumber(storedBaseObject["survey_in_duration"]);
    const double surveyDuration = owner_->surveyInTargetSeconds_ > 0 ? owner_->surveyInTargetSeconds_ : savedDuration;
    const double maxSurveyDuration = owner_->sensorType_ == "Unicorecomm" ? 3600 : 604800;
    const bool validSavedSurvey = savedSurvey && std::isfinite(surveyDuration) && surveyDuration >= 1
        && surveyDuration <= maxSurveyDuration && std::floor(surveyDuration) == surveyDuration;
    const String altitudeReference = storedBaseObject["altitude_reference"] | "LEGACY";
    const bool validSavedPosition = std::isfinite(config.restoreLatitude) && std::isfinite(config.restoreLongitude)
        && std::isfinite(config.restoreAltitude) && std::abs(config.restoreLatitude) <= 90.0
        && std::abs(config.restoreLongitude) <= 180.0 && config.restoreAltitude >= -12000.0 && config.restoreAltitude <= 100000.0
        && (owner_->sensorType_ != "Unicorecomm" || altitudeReference == "ELLIPSOID" || altitudeReference == "LEGACY");
    return baseParsed && !config.reference.isNull() && std::isfinite(config.referenceLatitude) && std::isfinite(config.referenceLongitude)
        && std::isfinite(config.referenceAltitude) && std::abs(config.referenceLatitude) <= 90.0 && std::abs(config.referenceLongitude) <= 180.0
        && (validSavedSurvey || (!savedSurvey && validSavedPosition))
        && !config.host.isEmpty() && !config.username.isEmpty() && !config.password.isEmpty() && !config.mountpoint.isEmpty() && config.port != 0;
}

bool BackendAgentReferenceCheck::startReferenceRover(const String &host, const uint16_t port,
                                              const String &username, const String &password,
                                              const String &mountpoint, String &error) const
{
    if (!tcpStreamMutex() || xSemaphoreTake(tcpStreamMutex(), pdMS_TO_TICKS(MUTEX_TIMEOUT_MS)) != pdTRUE)
    {
        error = "network transport is busy";
        return false;
    }
    stopNtrip();
    const auto started = startNtripRover(host, port, username, password, mountpoint,
                                         NtripRoverOptions{});
    if (!started)
        error = ntripRoverLastError();
    xSemaphoreGive(tcpStreamMutex());
    return started;
}

bool BackendAgentReferenceCheck::waitForReferenceFix(const uint32_t timeoutSeconds, String &failureReason)
{
    const uint32_t waitStartedMs = millis();
    uint32_t nextSecondMs = waitStartedMs;
    while (millis() - waitStartedMs < timeoutSeconds * 1000UL)
    {
        if (owner_->workflowCancelRequested_)
        {
            failureReason = "cancelled by user";
            return false;
        }
        if (owner_->loopNtripRoverLocked() == 504)
        {
            failureReason = ntripRoverLastError();
            return false;
        }
        if (const uint32_t now = millis(); static_cast<int32_t>(now - nextSecondMs) >= 0)
        {
            nextSecondMs = now + 1000UL;
            const GnssTelemetrySnapshot snapshot = getGnssTelemetrySnapshot();
            const auto fixed = freshRtkSample(now, snapshot.lastGgaMs, snapshot.fixStatus.data());
            DynamicJsonDocument details(512);
            details["fix_status"] = snapshot.fixStatus.data();
            details["elapsed"] = (now - waitStartedMs) / 1000UL;
            String serialized;
            serializeJson(details, serialized);
            owner_->setWorkflowProgress("reference_check_wait_fix", 2, 4, serialized);
            if (fixed)
                return true;
        }
        vTaskDelay(pdMS_TO_TICKS(100));
    }
    failureReason = "RTK fix timeout";
    return false;
}

bool BackendAgentReferenceCheck::collectReferenceSamples(const uint16_t requestedSamples,
                                           std::vector<double> &latitudes,
                                           std::vector<double> &longitudes,
                                           std::vector<double> &altitudes,
                                           String &failureReason)
{
    latitudes.reserve(requestedSamples);
    longitudes.reserve(requestedSamples);
    altitudes.reserve(requestedSamples);
    const uint32_t averageStartedMs = millis();
    uint32_t lastSampleGgaMs = 0;
    uint32_t nextSecondMs = averageStartedMs;
    const uint32_t averagingSeconds = requestedSamples > 60U ? requestedSamples : 60U;
    while (millis() - averageStartedMs < averagingSeconds * 1000UL && latitudes.size() < requestedSamples)
    {
        if (owner_->workflowCancelRequested_)
        {
            failureReason = "cancelled by user";
            return false;
        }
        if (owner_->loopNtripRoverLocked() == 504)
        {
            failureReason = ntripRoverLastError();
            return false;
        }
        if (const uint32_t now = millis(); static_cast<int32_t>(now - nextSecondMs) >= 0)
        {
            nextSecondMs = now + 1000UL;
            const GnssTelemetrySnapshot snapshot = getGnssTelemetrySnapshot();
            if (const auto usable = freshRtkSample(now, snapshot.lastGgaMs, snapshot.fixStatus.data());
                usable && snapshot.lastGgaMs != lastSampleGgaMs && std::isfinite(snapshot.latitude) && std::isfinite(snapshot.longitude) && std::isfinite(snapshot.altitude) && snapshot.latitude >= -90.0 && snapshot.latitude <= 90.0 && snapshot.longitude >= -180.0 && snapshot.longitude <= 180.0)
            {
                lastSampleGgaMs = snapshot.lastGgaMs;
                latitudes.push_back(snapshot.latitude);
                longitudes.push_back(snapshot.longitude);
                altitudes.push_back(snapshot.altitude);
            }
            DynamicJsonDocument details(768);
            details["samples_collected"] = latitudes.size();
            details["samples_target"] = requestedSamples;
            details["fix_status"] = snapshot.fixStatus.data();
            String serialized;
            serializeJson(details, serialized);
            owner_->setWorkflowProgress("reference_check_averaging", 3, 4, serialized);
        }
        vTaskDelay(pdMS_TO_TICKS(100));
    }
    if (latitudes.size() < 5)
    {
        failureReason = "insufficient valid reference samples";
        return false;
    }
    return true;
}

String BackendAgentReferenceCheck::buildReferenceCheckResult(JsonObject reference, const double measuredLatitude,
                                               const double measuredLongitude,
                                               const double measuredAltitude,
                                               const size_t sampleCount) const
{
    const auto meanLatitudeRad = (measuredLatitude + coordinateNumber(reference["lat"])) * 3.14159265358979323846 / 360.0;
    DynamicJsonDocument result(2048);
    result["reference_coord"]["lat"] = reference["lat"];
    result["reference_coord"]["lon"] = reference["lon"];
    result["reference_coord"]["alt"] = reference["alt"];
    result["measured_coord"]["lat"] = measuredLatitude;
    result["measured_coord"]["lon"] = measuredLongitude;
    result["measured_coord"]["alt"] = measuredAltitude;
    result["delta_n_m"] = (measuredLatitude - coordinateNumber(reference["lat"])) * 3.14159265358979323846 / 180.0 * 6378137.0;
    result["delta_e_m"] = (measuredLongitude - coordinateNumber(reference["lon"])) * 3.14159265358979323846 / 180.0 * 6378137.0 * cos(meanLatitudeRad);
    result["delta_u_m"] = measuredAltitude - coordinateNumber(reference["alt"]);
    result["sample_count"] = sampleCount;
    String resultJson;
    serializeJson(result, resultJson);
    return resultJson;
}

bool BackendAgentReferenceCheck::runReferenceCheckWorkflow(JsonObject payload)
{
    ReferenceCheckConfig config;
    if (!owner_->prepareReferenceCheckConfig(payload, config))
    {
        owner_->setAgentState(owner_->normalAgentState());
        owner_->setWorkflowProgress("reference_check_failed", 0, 4, R"({"reason":"missing or invalid reference/CORS configuration"})");
        owner_->saveStatePreferences();
        return false;
    }

    DynamicJsonDocument storedBase(CONFIG_DOCUMENT_SIZE);
    deserializeJson(storedBase, owner_->baseConfig_);
    if (storedBase.size() == 0 && owner_->surveyInTargetSeconds_ > 0)
        storedBase["base_setup_method"] = "SURVEY_IN";
    if (storedBase["base_setup_method"] == "SURVEY_IN" && owner_->surveyInTargetSeconds_ > 0)
        storedBase["survey_in_duration"] = owner_->surveyInTargetSeconds_;

    auto cleanup = [&]()
    {
        if (!owner_->stopNtripRoverLocked())
            return false;
        return owner_->restoreWorkflowBase(storedBase.as<JsonObjectConst>()) && owner_->restartConfiguredNtrip();
    };
    auto finish = [&](const bool success, const bool cancelled, const String &reason)
    {
        const auto cleanupSucceeded = cleanup();
        const auto completed = success && cleanupSucceeded;
        const auto stopped = cancelled && cleanupSucceeded;
        owner_->setAgentState(owner_->normalAgentState());
        DynamicJsonDocument details(1024);
        if (!reason.isEmpty())
            details["reason"] = reason;
        if (!cleanupSucceeded)
            details["cleanup_error"] = "could not safely restore base/NTRIP state";
        String serialized;
        serializeJson(details, serialized);
        const char *stage = stopped ? "stopped" : "reference_check_failed";
        if (completed)
            stage = "reference_check_completed";
        owner_->setWorkflowProgress(stage, 4, 4, serialized);
        owner_->saveStatePreferences();
    };

    owner_->setAgentState("reference_check_rover");
    owner_->setWorkflowProgress("reference_check_set_rover", 1, 4);
    if (!owner_->applyRoverMode())
    {
        finish(false, false, "cannot configure GNSS rover mode");
        return false;
    }

    String failureReason;
    if (!owner_->startReferenceRover(config.host, config.port, config.username, config.password, config.mountpoint, failureReason))
    {
        finish(false, false, failureReason);
        return false;
    }

    owner_->setAgentState("reference_check_wait_fix");
    owner_->setWorkflowProgress("reference_check_wait_fix", 2, 4);
    if (!owner_->waitForReferenceFix(config.timeoutSeconds, failureReason))
    {
        finish(false, failureReason == "cancelled by user",
               failureReason);
        return false;
    }

    owner_->setAgentState("reference_check_averaging");
    owner_->setWorkflowProgress("reference_check_averaging", 3, 4);
    std::vector<double> latitudes;
    std::vector<double> longitudes;
    std::vector<double> altitudes;
    if (!owner_->collectReferenceSamples(config.requestedSamples, latitudes, longitudes, altitudes,
                                 failureReason))
    {
        finish(false, failureReason == "cancelled by user",
               failureReason);
        return false;
    }

    auto measuredLatitude = 0.0;
    auto measuredLongitude = 0.0;
    auto measuredAltitude = 0.0;
    for (size_t index = 0; index < latitudes.size(); ++index)
    {
        measuredLatitude += latitudes[index];
        measuredLongitude += longitudes[index];
        measuredAltitude += altitudes[index];
    }
    measuredLatitude /= latitudes.size();
    measuredLongitude /= longitudes.size();
    measuredAltitude /= altitudes.size();
    if (!owner_->stopNtripRoverLocked())
    {
        finish(false, false, "cannot acquire transport lock to stop CORS reference session");
        return false;
    }

    const auto resultJson = owner_->buildReferenceCheckResult(
        config.reference, measuredLatitude, measuredLongitude, measuredAltitude, latitudes.size());

    if (!cleanup())
    {
        owner_->setAgentState(owner_->normalAgentState());
        owner_->setWorkflowProgress("reference_check_failed", 4, 4,
                            R"({"reason":"could not safely restore base/NTRIP state"})");
        owner_->saveStatePreferences();
        return false;
    }
    owner_->setAgentState(owner_->normalAgentState());
    owner_->setWorkflowProgress("reference_check_completed", 4, 4, resultJson);
    owner_->saveStatePreferences();
    return true;
}
