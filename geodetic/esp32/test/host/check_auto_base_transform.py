"""Check that failed coordinate conversion cannot reach receiver configuration."""
from pathlib import Path
import subprocess
import tempfile
from host_coverage import backend_source, compile_cpp, mapped, run_cpp
root = Path(__file__).resolve().parents[2]
agent = backend_source((root / 'src/functions/backend/Backend_Agent.cpp'))
json_bool = agent[agent.index('    bool jsonBool('):agent.index('    String jsonString(')]
workflow = backend_source((root / 'src/functions/backend/Backend_Agent_Workflows.cpp'))
datum_report = workflow[workflow.index('    void appendAutoBaseDatumReport('):workflow.index('    bool acceptAutoBaseLocationReply(')]
location_method = workflow[workflow.index('bool BackendAgent::resolveAutoBaseLocation('):workflow.index('bool BackendAgent::waitForAutoBaseFix(')]
begin = workflow.index('bool BackendAgent::completeAutoBaseSetup(')
end = workflow.index('    return applyAutoBasePosition(', begin)
method = workflow[begin:end] + '    reachedWrite = true;\n    (void)resultJson;\n    return true;\n}\n'
full_end = workflow.index('\nnamespace\n{\n    bool missingAutoNearestPosition(', begin)
full_method = workflow[begin:full_end]
run_end = workflow.index('\nbool BackendAgent::prepareReferenceCheckConfig(', full_end)
run_method = workflow[full_end:run_end]
sampling = workflow[workflow.index('bool BackendAgent::waitForAutoBaseFix('):workflow.index('String BackendAgent::buildAutoBaseResult(')]
reference_methods = workflow[workflow.index('bool BackendAgent::waitForReferenceFix('):]
auto_config = workflow[workflow.index('bool BackendAgent::prepareAutoBaseConfig('):workflow.index('bool BackendAgent::startAutoBaseRover(')]
reference_config = workflow[workflow.index('bool BackendAgent::prepareReferenceCheckConfig('):workflow.index('bool BackendAgent::startReferenceRover(')]
result_method = workflow[workflow.index('String BackendAgent::buildAutoBaseResult('):begin]
config_start = workflow.index('    DynamicJsonDocument baseConfig(CONFIG_DOCUMENT_SIZE);', begin)
config_end = workflow.index('    setAgentState(normalAgentState());', config_start)
config_update = workflow[config_start:config_end]
harness = r'''
#include <Arduino.h>
#include <ArduinoJson.h>
#include <array>
#include <cassert>
#include <cmath>
#include <cstring>
#include <limits>
#include <vector>
#include <strings.h>
#include "functions/backend/Vn2000_Datum.h"
#include "functions/backend/Base_Sample.h"
#include "functions/gnss/gnss_cmd_builder.h"
#include "functions/gnss/ublox_commands.h"
int &tcpStreamMutex() { static int mutex = 1; return mutex; } constexpr int MUTEX_TIMEOUT_MS = 1500, pdTRUE = 1;
constexpr size_t CONFIG_DOCUMENT_SIZE = 6144, AUTO_BASE_RESULT_SIZE = 6144, PROGRESS_DOCUMENT_SIZE = 8192;
uint32_t now = 1000;
uint32_t millis() { return now; }
template<class T, class L, class H> T constrain(T value, L low, H high) { return value < low ? T(low) : value > high ? T(high) : value; }
int pdMS_TO_TICKS(int n) { return n; }
uint32_t cancelAt = 0;
bool *cancelFlag = nullptr;
void vTaskDelay(int ticks) {
    now += ticks;
    if (cancelFlag && cancelAt && now >= cancelAt) *cancelFlag = true;
}
uint32_t disconnectAt = 0;
bool sourceAvailable = true;
const char *sourceError = "ERROR - NO STATION WITHIN 20 KM";
const char *ntripRoverLastError() { return "caster disconnected"; }
struct GnssTelemetrySnapshot {
    uint32_t lastGgaMs; std::array<char, 16> fixStatus; double latitude, longitude, altitude;
};
bool hasFixed = true;
uint32_t invalidSamplesAt = 0;
GnssTelemetrySnapshot getGnssTelemetrySnapshot() {
    return {now, hasFixed ? std::array<char, 16>{"RTK_FIXED"} : std::array<char, 16>{"RTK_FLOAT"},
            invalidSamplesAt && now >= invalidSamplesAt ? NAN : 21.0, 105, 10};
}
uint32_t requestStarted = 0; bool provideLocation = false; int realLocation = 0;
int xQueueReset(int) { requestStarted = now; return 1; }
int xQueueReceive(int, void *out, int timeout) {
    now += timeout;
    if (!provideLocation) return 0;
    // Responses captured from the CORS backend's administrative-boundary resolver.
    if (realLocation == 1) {
        std::snprintf(static_cast<char *>(out), 1536, R"({"request_id":"boot:%u","location":{"input_coord":{"lat":21.08499,"lon":105.78666,"alt":-7.9815},"source":"administrative_boundaries_34","province_code":"01","province_name":"Thành phố Hà Nội","projection_options":[{"region":"Hà Nội","l0_deg":105,"k0":0.9999,"zone_width_deg":3}],"l0_deg":105,"k0":0.9999,"state":"resolved","zone_width_deg":3}})", requestStarted);
    } else if (realLocation == 2) {
        std::snprintf(static_cast<char *>(out), 1536, R"({"request_id":"boot:%u","location":{"input_coord":{"lat":21,"lon":105,"alt":10},"source":"administrative_boundaries_34","province_code":"25","province_name":"Tỉnh Phú Thọ","projection_options":[{"region":"Phú Thọ","l0_deg":104.75,"k0":0.9999,"zone_width_deg":3},{"region":"Vĩnh Phúc","l0_deg":105,"k0":0.9999,"zone_width_deg":3},{"region":"Hoà Bình","l0_deg":106,"k0":0.9999,"zone_width_deg":3}],"l0_deg":null,"k0":null,"state":"projection_ambiguous"}})", requestStarted);
    } else
    std::snprintf(static_cast<char *>(out), 1536, R"({"request_id":"boot:%u","location":{"input_coord":{"lat":21,"lon":105,"alt":10},"l0_deg":105,"k0":0.9999,"province_name":"Hà Nội","projection_options":[{"region":"A","l0_deg":105,"k0":0.9999},{"region":"B","l0_deg":105,"k0":0.9999},{"region":"C","l0_deg":105,"k0":0.9999}]}})", requestStarted);
    provideLocation = false; return 1;
}
bool allowLock = true;
int xSemaphoreTake(int, int) { return allowLock ? 1 : 0; }
void xSemaphoreGive(int) {}
bool roverStopped = false;
void stopNtripRover() { roverStopped = true; }
Vn2000Datum sessionDatum;
Vn2000Datum ntripRoverDatum() { roverStopped = false; return sessionDatum; }
double coordinateNumber(JsonVariantConst v) {
    if (v.isNull()) return NAN;
    if (v.is<const char *>()) { const char *p = v.as<const char *>(); char *end = nullptr; double value = std::strtod(p, &end); return end != p && *end == 0 ? value : NAN; }
    return v.as<double>();
}
bool datumTransformOk = true, cancelDuringTransform = false; int datumCalls = 0;
bool transformVn2000(double lat, double lon, double alt, const Vn2000Datum &, Vn2000Result &out) {
    assert(roverStopped);
    if (cancelDuringTransform && cancelFlag) *cancelFlag = true;
    ++datumCalls; out.latitude = lat; out.longitude = lon; out.altitude = alt; return datumTransformOk;
}
MATCHER_PLACEHOLDER
struct BackendAgent {
    struct AutoBaseLocationReply { static constexpr size_t capacity = 1536; std::array<char, capacity> json{}; };
    int autoBaseLocationQueue_ = 0;
    String statusBootId_ = "boot";
    bool workflowCancelRequested_ = false;
    uint32_t surveyInTargetSeconds_ = 0;
    String baseStartupState_, phase, phaseDetails;
    void markStatusDirty() {}
    bool stopOk = true, roverModeOk = true, referenceRoverOk = true;
    bool stopNtripRoverLocked() { return stopOk; }
    void setWorkflowProgress(const char *value, int, int, const String &details = String()) { phase = value; phaseDetails = details; }
    struct ProjectedPosition { double latitude, longitude, altitude; double northing = 0, easting = 0; };
    bool transformAutoBasePosition(JsonObject, Vn2000Datum &, JsonDocument &, ProjectedPosition &, double &, const char *&, String &);
    void appendAutoBaseReport(JsonDocument &, JsonObject, const ProjectedPosition &, double, double, double, const String &) const;
    bool applyAutoBasePosition(JsonDocument &, const ProjectedPosition &, size_t, const char *, const String &, const String &, String &);
    bool reachedWrite = false, failFinalResult = false;
    bool receiverOk = true, saveOk = true, restartOk = true;
    String sensorType_ = "Ublox";
    String reportJson;
    String baseConfig_ = R"({"base_setup_method":"SURVEY_IN","survey_in_duration":300})";
    int configWrites = 0;
    bool restoreWorkflowBase(JsonObjectConst) { ++configWrites; return receiverOk; }
    bool saveStatePreferences() { return saveOk; }
    bool restartConfiguredNtrip() { return restartOk; }
    bool applyRoverMode() { return roverModeOk; }
    int loopNtripRoverLocked() { return disconnectAt && now >= disconnectAt ? 504 : 200; }
    struct AutoBaseConfig {
        String host; uint16_t port = 0; String username, password, mountpoint;
        uint8_t ntripVersion = 0; uint32_t timeoutSeconds = 0; uint8_t fixedStreakRequired = 0;
    };
    struct AutoBaseResultInput {
        double finalLatitude = 0, finalLongitude = 0, finalAltitude = 0;
        double rawLatitude = 0, rawLongitude = 0, rawAltitude = 0;
        bool transformed = false, transportRestored = false; size_t sampleCount = 0;
        const char *projectionSource = "", *provinceCode = "", *provinceName = "";
        double centralMeridianDeg = 0, scale = 0;
    };
    struct ReferenceCheckConfig {
        JsonObject reference;
        double referenceLatitude = 0, referenceLongitude = 0, referenceAltitude = 0;
        double restoreLatitude = 0, restoreLongitude = 0, restoreAltitude = 0;
        String host; uint16_t port = 0; String username, password, mountpoint;
        uint32_t timeoutSeconds = 0; uint16_t requestedSamples = 0;
    };
    bool prepareAutoBaseConfig(JsonObject, AutoBaseConfig &) const;
    bool startAutoBaseRover(const AutoBaseConfig &, String &error, String *selected) {
        if (!sourceAvailable) { error = sourceError; return false; }
        if (selected) *selected = "station";
        return true;
    }
    bool prepareReferenceCheckConfig(JsonObject, ReferenceCheckConfig &);
    bool startReferenceRover(const String &, uint16_t, const String &, const String &, const String &, String &error) {
        if (!referenceRoverOk) error = "caster unavailable";
        return referenceRoverOk;
    }
    void setAgentState(const String &) {}
    String normalAgentState() { return "online"; }
    void publishConfigState(const char *) {}
    bool applyCandidate(String &);
    String buildRealAutoBaseResult(const AutoBaseResultInput &, JsonObjectConst) const;
    String buildAutoBaseResult(const AutoBaseResultInput &input, JsonObjectConst report) {
        if (input.transportRestored && failFinalResult) return String();
        reportJson.clear(); serializeJson(report, reportJson);
        return buildRealAutoBaseResult(input, report);
    }
    bool resolveAutoBaseLocation(double, double, double, JsonDocument &, String &);
    bool completeAutoBaseSetup(JsonObject, const std::vector<double> &, const std::vector<double> &, const std::vector<double> &, String &, String &, const String &);
    bool completeAutoBaseSetupFull(JsonObject, const std::vector<double> &, const std::vector<double> &, const std::vector<double> &, String &, String &, const String &);
    bool waitForAutoBaseFix(uint32_t, uint8_t, bool &, String &, const String &);
    bool collectAutoBaseSamples(int, std::vector<double> &, std::vector<double> &, std::vector<double> &, bool &, String &, const String &);
    bool restoreAutoBaseAfterReview(JsonDocument &);
    bool prepareAutoBaseSnapshot(JsonDocument &) const;
    bool waitForAutoNearestPosition(uint32_t) const;
    bool startSurveyInFallback(JsonObject, JsonDocument &, const String &, const String &, String &);
    void finishAutoBaseWorkflow(JsonDocument &, bool, const String &, bool, bool, const String &);
    bool runAutoBaseWorkflow(JsonObject);
    bool waitForReferenceFix(uint32_t, String &);
    bool collectReferenceSamples(uint16_t, std::vector<double> &, std::vector<double> &, std::vector<double> &, String &);
    String buildReferenceCheckResult(JsonObject, double, double, double, size_t) const;
    bool runReferenceCheckWorkflow(JsonObject);
};
'''
matcher = workflow[workflow.index('    bool acceptAutoBaseLocationReply('):workflow.index('} // namespace')]
harness = harness.replace('MATCHER_PLACEHOLDER', matcher)
candidate = r'''
bool BackendAgent::applyCandidate(String &failureReason) {
    ProjectedPosition result{21, 105, 10};
    DynamicJsonDocument report(CONFIG_DOCUMENT_SIZE);
    if (deserializeJson(report, reportJson)) return false;
    const bool transformed=true;
    const double centralMeridianDeg=105, scale=0.9999;
    const char *projectionSource="rtcm1025";
    const String provinceCode="01", provinceName="Hanoi";
''' + config_update + '\n    return true;\n}\n'
checks = r'''
int main() {
    BackendAgent agent;
    DynamicJsonDocument doc(256); JsonObject payload = doc.to<JsonObject>();
    std::vector<double> lat{21}, lon{105}, alt{10}; String resultJson, error;
    payload["enable_itrf_vn2000_transform"] = true;
    payload["ip"] = "other-caster.example";
    agent.workflowCancelRequested_ = true;
    payload["auto_apply"] = true;
    assert(!agent.completeAutoBaseSetup(payload, lat, lon, alt, resultJson, error, "station"));
    assert(error == "cancelled by user" && !agent.reachedWrite && datumCalls == 0);
    agent.workflowCancelRequested_ = false;
    payload["auto_apply"] = false;
    assert(agent.completeAutoBaseSetup(payload, lat, lon, alt, resultJson, error, "station"));
    DynamicJsonDocument report(4096);
    assert(!deserializeJson(report, agent.reportJson));
    assert(report["transform_applied"] == false && report["projection_source"] == "not_used");
    assert(report["calculated_coord"]["lat"] == report["input_coord"]["lat"]);
    assert(datumCalls == 0);
    payload["enable_itrf_vn2000_transform"] = false;
    assert(agent.completeAutoBaseSetup(payload, lat, lon, alt, resultJson, error, "station"));
    assert(!agent.reachedWrite && !resultJson.isEmpty() && datumCalls == 0);
    std::vector<double> preciseLat{-84.54808557036529}, preciseLon{105}, preciseAlt{650.1759102147155};
    assert(agent.completeAutoBaseSetup(payload, preciseLat, preciseLon, preciseAlt, resultJson, error, "station"));
    report.clear(); assert(!deserializeJson(report, agent.reportJson));
    assert(report["output_coord"]["lat"] == "-84.548085570");
    assert(report["output_coord"]["alt"] == "650.1759");
    payload["ip"] = "VNGEONET.VN";
    assert(agent.completeAutoBaseSetup(payload, lat, lon, alt, resultJson, error, "station"));
    report.clear(); assert(!deserializeJson(report, agent.reportJson));
    assert(report["transform_applied"] == false && report["projection_source"] == "not_used");
    payload["enable_itrf_vn2000_transform"] = "false";
    assert(agent.completeAutoBaseSetup(payload, lat, lon, alt, resultJson, error, "station"));
    report.clear(); assert(!deserializeJson(report, agent.reportJson));
    assert(report["transform_applied"] == false);
    payload["enable_itrf_vn2000_transform"] = "off";
    assert(agent.completeAutoBaseSetup(payload, lat, lon, alt, resultJson, error, "station"));
    payload["enable_itrf_vn2000_transform"] = 0;
    assert(agent.completeAutoBaseSetup(payload, lat, lon, alt, resultJson, error, "station"));
    payload["enable_itrf_vn2000_transform"] = "on";
    assert(!agent.completeAutoBaseSetup(payload, lat, lon, alt, resultJson, error, "station"));
    assert(error == "missing RTCM 1021 from this CORS session");
    payload["enable_itrf_vn2000_transform"] = true;
    assert(!agent.completeAutoBaseSetup(payload, lat, lon, alt, resultJson, error, "station"));
    assert(error == "missing RTCM 1021 from this CORS session");
    sessionDatum.messages.has1021 = true;
    assert(!agent.completeAutoBaseSetup(payload, lat, lon, alt, resultJson, error, "station"));
    assert(error == "location reply queue could not be allocated");
    BackendAgent cancelledDuringConversion;
    cancelFlag = &cancelledDuringConversion.workflowCancelRequested_;
    cancelDuringTransform = true; sessionDatum.messages.has1025 = true;
    assert(!cancelledDuringConversion.completeAutoBaseSetup(payload, lat, lon, alt, resultJson, error, "station"));
    assert(error == "cancelled by user" && !cancelledDuringConversion.reachedWrite);
    cancelDuringTransform = false; cancelFlag = nullptr; sessionDatum.messages.has1025 = false;
    agent.autoBaseLocationQueue_ = 1;
    assert(!agent.completeAutoBaseSetup(payload, lat, lon, alt, resultJson, error, "station"));
    assert(error == "backend location ACK timed out or did not match sampled LLH");
    agent.workflowCancelRequested_ = true;
    assert(!agent.completeAutoBaseSetup(payload, lat, lon, alt, resultJson, error, "station"));
    assert(error == "cancelled by user");
    agent.workflowCancelRequested_ = false;
    provideLocation = true;
    const bool located = agent.completeAutoBaseSetup(payload, lat, lon, alt, resultJson, error, "station");
    if (!located) std::fprintf(stderr, "location report failure: %s\n", error.c_str());
    assert(located);
    report.clear(); assert(!deserializeJson(report, agent.reportJson));
    assert(report["location"]["province_name"] == "Hà Nội");
    assert(report["location"]["projection_options"][0]["l0_deg"] == 105);
    DynamicJsonDocument resultDoc(AUTO_BASE_RESULT_SIZE);
    assert(!deserializeJson(resultDoc, resultJson));
    assert(resultDoc["conversion_report"]["location"]["province_name"] == "Hà Nội");
    assert(agent.applyCandidate(error));
    DynamicJsonDocument applied(8192);
    assert(!deserializeJson(applied, agent.baseConfig_));
    assert(applied["conversion_report"]["location"]["province_name"] == "Hà Nội");
    assert(applied["conversion_report"]["location"]["projection_options"].size() == 3);
    // Exercise actual CORS replies: a unique projection applies; ambiguous options do not.
    realLocation = 1; provideLocation = true;
    std::vector<double> hanoiLat{21.08499}, hanoiLon{105.78666}, hanoiAlt{-7.9815};
    assert(agent.completeAutoBaseSetup(payload, hanoiLat, hanoiLon, hanoiAlt, resultJson, error, "station"));
    report.clear(); assert(!deserializeJson(report, agent.reportJson));
    assert(report["location"]["province_name"] == "Thành phố Hà Nội");
    assert(report["location"]["projection_options"].size() == 1);
    assert(agent.applyCandidate(error));
    applied.clear(); assert(!deserializeJson(applied, agent.baseConfig_));
    assert(applied["conversion_report"]["location"]["state"] == "resolved");
    realLocation = 2; provideLocation = true; agent.reachedWrite = false;
    assert(!agent.completeAutoBaseSetup(payload, lat, lon, alt, resultJson, error, "station"));
    assert(error == "province projection unresolved; RTCM 1025 or a unique server region is required");
    assert(!agent.reachedWrite);
    realLocation = 0;
    sessionDatum.messages.has1025 = true; sessionDatum.projection.centralMeridianDeg = 105; sessionDatum.projection.scale = 0.9999;
    sessionDatum.projection.longitudeRaw = 9545454545LL; sessionDatum.projection.frameBytes = 31;
    sessionDatum.projection.type = 1; sessionDatum.projection.scaleRaw = 690000000;
    std::strcpy(sessionDatum.projection.frameHex.data(), "d30019401070400000000471e827a3490484000ee6b28000000000002264a8");
    sessionDatum.helmert.kT = 1.00000008613; sessionDatum.messages.count1021 = 2;
    datumTransformOk = false;
    assert(!agent.completeAutoBaseSetup(payload, lat, lon, alt, resultJson, error, "station"));
    assert(!agent.reachedWrite && error == "VN2000 conversion failed; no candidate coordinates were installed");
    datumTransformOk = true;
    assert(agent.completeAutoBaseSetup(payload, lat, lon, alt, resultJson, error, "station"));
    report.clear();
    assert(!deserializeJson(report, agent.reportJson));
    assert(report["source"]["mountpoint"] == "station" && report["projection_source"] == "rtcm1025");
    assert(report["parameter_source"] == "rtcm1021" && report["received_messages"]["1021"] == 2);
    assert(report["zone_width_source"] == "inferred_from_k0");
    assert(report["zone_width_deg"] == 3);
    assert(std::abs(coordinateNumber(report["parameters"]["kT"]) - 1.00000008613) < 1e-15);
    assert(report["receiver_write_completed"] == false && report["auto_applied"] == false);
    assert(agent.applyCandidate(error));
    applied.clear();
    assert(!deserializeJson(applied, agent.baseConfig_));
    assert(applied["conversion_report"]["rtcm1025"]["projection_type"] == 1);
    assert(applied["conversion_report"]["rtcm1025"]["raw_k0"] == 690000000);
    assert(applied["conversion_report"]["rtcm1025"]["raw_l0"] == "9545454545");
    assert(applied["conversion_report"]["rtcm1025"]["frame_bytes"] == 31);
    assert(applied["conversion_report"]["rtcm1025"]["frame_hex"] == sessionDatum.projection.frameHex.data());
    assert(applied["conversion_report"]["rtcm1025"]["frame_truncated"] == false);
    assert(applied["conversion_report"]["receiver_write_completed"] == true);
    sessionDatum.projection.scale = 0.9996; sessionDatum.projection.scaleRaw = 660000000;
    std::strcpy(sessionDatum.projection.frameHex.data(), "d30019401070400000000471e827a33ab668000ee6b2800000000000e9a16f");
    assert(agent.completeAutoBaseSetup(payload, lat, lon, alt, resultJson, error, "station"));
    report.clear(); assert(!deserializeJson(report, agent.reportJson));
    assert(report["zone_width_deg"] == 6);
    assert(report["rtcm1025"]["raw_k0"] == 660000000);
    assert(report["rtcm1025"]["frame_hex"] == sessionDatum.projection.frameHex.data());
    sessionDatum.projection.scale = 0.9998;
    assert(agent.completeAutoBaseSetup(payload, lat, lon, alt, resultJson, error, "station"));
    report.clear(); assert(!deserializeJson(report, agent.reportJson));
    assert(!report.containsKey("zone_width_deg"));
    payload["resN"] = "invalid";
    assert(!agent.completeAutoBaseSetup(payload, lat, lon, alt, resultJson, error, "station"));
    assert(error == "invalid CORS shift");
    payload.remove("resN");
    sessionDatum.messages.has1025 = false;
    payload["l0_deg"] = 105; payload["k0"] = 0.9999;
    assert(agent.completeAutoBaseSetup(payload, lat, lon, alt, resultJson, error, "station"));
    payload["auto_apply"] = true;
    agent.failFinalResult = true; agent.reachedWrite = false;
    assert(!agent.completeAutoBaseSetup(payload, lat, lon, alt, resultJson, error, "station"));
    assert(!agent.reachedWrite && error == "cannot allocate Auto Base result");
    agent.failFinalResult = false;
    assert(agent.completeAutoBaseSetup(payload, lat, lon, alt, resultJson, error, "station"));
    assert(agent.reachedWrite);
    payload["auto_apply"] = false; payload["enable_itrf_vn2000_transform"] = false;
    sessionDatum.messages.has1025 = true; sessionDatum.messages.count1025 = 2; sessionDatum.projection.scaleRaw = 660000000;
    assert(agent.completeAutoBaseSetup(payload, lat, lon, alt, resultJson, error, "station"));
    report.clear(); assert(!deserializeJson(report, agent.reportJson));
    assert(report["transform_applied"] == false && report["rtcm1025_used"] == false);
    assert(report["received_messages"]["1025"] == 2 && report["rtcm1025"]["raw_k0"] == 660000000);
    allowLock = false;
    assert(!agent.completeAutoBaseSetup(payload, lat, lon, alt, resultJson, error, "station"));
    payload["enable_itrf_vn2000_transform"] = true;
    assert(!agent.completeAutoBaseSetup(payload, lat, lon, alt, resultJson, error, "station"));
    assert(error == "cannot acquire rover transport for datum readback");
    allowLock = true;
    BackendAgent full;
    DynamicJsonDocument fullRequest(512); fullRequest["ip"] = "other-caster.example"; fullRequest["auto_apply"] = true;
    fullRequest["port"] = 2101; fullRequest["user"] = "user"; fullRequest["password"] = "password"; fullRequest["mountpoint"] = "station";
    const String previous = full.baseConfig_;
    assert(full.completeAutoBaseSetupFull(fullRequest.as<JsonObject>(), lat, lon, alt, resultJson, error, "station"));
    DynamicJsonDocument finalConfig(8192), finalResult(8192);
    assert(!deserializeJson(finalConfig, full.baseConfig_) && !deserializeJson(finalResult, resultJson));
    assert(finalConfig["base_setup_method"] == "FIXED_LLA" && finalConfig["accuracy"] == 5);
    assert(finalResult["conversion_report"]["receiver_write_completed"] == true && finalResult["configured_ntrip_restarted"] == true);
    BackendAgent failResult; failResult.failFinalResult = true;
    assert(!failResult.completeAutoBaseSetupFull(fullRequest.as<JsonObject>(), lat, lon, alt, resultJson, error, "station"));
    assert(failResult.configWrites == 0 && failResult.baseConfig_ == previous && error == "cannot allocate Auto Base result");
    BackendAgent failReadback; failReadback.receiverOk = false;
    assert(!failReadback.completeAutoBaseSetupFull(fullRequest.as<JsonObject>(), lat, lon, alt, resultJson, error, "station"));
    assert(failReadback.baseConfig_ == previous && error == "receiver did not confirm automatically measured Fixed LLA");
    BackendAgent failSave; failSave.saveOk = false;
    assert(!failSave.completeAutoBaseSetupFull(fullRequest.as<JsonObject>(), lat, lon, alt, resultJson, error, "station"));
    assert(failSave.baseConfig_ == previous && error == "could not save automatically applied Fixed LLA");
    BackendAgent failRestart; failRestart.restartOk = false;
    assert(!failRestart.completeAutoBaseSetupFull(fullRequest.as<JsonObject>(), lat, lon, alt, resultJson, error, "station"));
    assert(failRestart.baseConfig_ == previous && error == "could not restore configured NTRIP after applying Fixed LLA");
    now = 1000; disconnectAt = 0;
    BackendAgent workflow; fullRequest["source_mode"] = "nearest";
    assert(workflow.runAutoBaseWorkflow(fullRequest.as<JsonObject>()));
    assert(workflow.phase == "completed" && workflow.configWrites == 1);
    finalConfig.clear(); assert(!deserializeJson(finalConfig, workflow.baseConfig_));
    assert(finalConfig["base_setup_method"] == "FIXED_LLA" && finalConfig["accuracy"] == 5);
    finalResult.clear(); assert(!deserializeJson(finalResult, workflow.phaseDetails));
    assert(finalResult["sample_count"] == 60 && finalResult["source_mountpoint"] == "station");
    now = 1000; sourceAvailable = false; BackendAgent fallback;
    assert(fallback.runAutoBaseWorkflow(fullRequest.as<JsonObject>()));
    finalConfig.clear(); assert(!deserializeJson(finalConfig, fallback.baseConfig_));
    assert(fallback.phase == "completed" && finalConfig["base_setup_method"] == "SURVEY_IN" && finalConfig["accuracy"] == 5);
    for (const char *reason : {"ERROR - NO STATION WITHIN 5 KM", "caster unauthorized", "network transport is busy"}) {
        now = 1000; sourceError = reason; BackendAgent rejected;
        assert(!rejected.runAutoBaseWorkflow(fullRequest.as<JsonObject>()));
        assert(rejected.phase == "failed" && rejected.baseConfig_ == previous && rejected.configWrites == 1);
    }
    sourceError = "ERROR - NO STATION WITHIN 20 KM";
    now = 1000; BackendAgent fallbackReceiverFailure; fallbackReceiverFailure.receiverOk = false;
    assert(!fallbackReceiverFailure.runAutoBaseWorkflow(fullRequest.as<JsonObject>()));
    assert(fallbackReceiverFailure.phase == "failed" && fallbackReceiverFailure.baseConfig_ == previous);
    now = 1000; BackendAgent fallbackSaveFailure; fallbackSaveFailure.saveOk = false;
    assert(!fallbackSaveFailure.runAutoBaseWorkflow(fullRequest.as<JsonObject>()));
    assert(fallbackSaveFailure.phase == "failed" && fallbackSaveFailure.baseConfig_ == previous);
    sourceAvailable = true;
    fullRequest["ip"] = "vngeonet.vn";
    fullRequest["enable_itrf_vn2000_transform"] = true;
    now = 1000; sessionDatum.messages.has1021 = false; BackendAgent missingDatum;
    assert(!missingDatum.runAutoBaseWorkflow(fullRequest.as<JsonObject>()));
    assert(missingDatum.phase == "failed" && missingDatum.baseConfig_ == previous && missingDatum.configWrites == 1);
    finalResult.clear(); assert(!deserializeJson(finalResult, missingDatum.phaseDetails));
    assert(finalResult["reason"] == "missing RTCM 1021 from this CORS session");
    now = 1000; sessionDatum.messages.has1021 = sessionDatum.messages.has1025 = true;
    sessionDatum.projection.centralMeridianDeg = 105; sessionDatum.projection.scale = 0.9999; datumTransformOk = false;
    BackendAgent conversionFailure;
    assert(!conversionFailure.runAutoBaseWorkflow(fullRequest.as<JsonObject>()));
    assert(conversionFailure.phase == "failed" && conversionFailure.baseConfig_ == previous && conversionFailure.configWrites == 1);
    finalResult.clear(); assert(!deserializeJson(finalResult, conversionFailure.phaseDetails));
    assert(finalResult["reason"] == "VN2000 conversion failed; no candidate coordinates were installed");
    datumTransformOk = true; fullRequest["ip"] = "other-caster.example";
    fullRequest.remove("enable_itrf_vn2000_transform");
    fullRequest["port"] = 0; BackendAgent invalidAuto;
    assert(!invalidAuto.runAutoBaseWorkflow(fullRequest.as<JsonObject>()) && invalidAuto.configWrites == 0 && invalidAuto.phase == "failed");
    fullRequest["port"] = 2101;
    now = 1000; BackendAgent roverFailure; roverFailure.roverModeOk = false;
    assert(!roverFailure.runAutoBaseWorkflow(fullRequest.as<JsonObject>()));
    assert(roverFailure.phase == "failed" && roverFailure.baseConfig_ == previous && roverFailure.configWrites == 1);
    now = 1000; BackendAgent stopFailure; stopFailure.stopOk = false; stopFailure.roverModeOk = false;
    assert(!stopFailure.runAutoBaseWorkflow(fullRequest.as<JsonObject>()));
    assert(stopFailure.phase == "failed" && stopFailure.baseConfig_ == previous && stopFailure.configWrites == 0);
    finalResult.clear(); assert(!deserializeJson(finalResult, stopFailure.phaseDetails));
    assert(finalResult["cleanup_error"] == "could not safely restore base/NTRIP state");
    now = 1000; disconnectAt = 7000;
    BackendAgent disconnected;
    assert(!disconnected.runAutoBaseWorkflow(fullRequest.as<JsonObject>()));
    assert(disconnected.phase == "failed" && disconnected.baseConfig_ == previous && disconnected.configWrites == 1);
    now = 1000; disconnectAt = 0; hasFixed = false;
    fullRequest["timeout"] = 30;
    BackendAgent noFix;
    assert(!noFix.runAutoBaseWorkflow(fullRequest.as<JsonObject>()));
    assert(noFix.phase == "failed" && noFix.baseConfig_ == previous && noFix.configWrites == 1);
    hasFixed = true; now = 1000; invalidSamplesAt = 6000;
    BackendAgent noSamples;
    assert(!noSamples.runAutoBaseWorkflow(fullRequest.as<JsonObject>()));
    assert(noSamples.phase == "failed" && noSamples.baseConfig_ == previous && noSamples.configWrites == 1);
    invalidSamplesAt = 0; now = 1000;
    BackendAgent cancelledWait; cancelFlag = &cancelledWait.workflowCancelRequested_; cancelAt = 2000;
    assert(!cancelledWait.runAutoBaseWorkflow(fullRequest.as<JsonObject>()));
    assert(cancelledWait.phase == "stopped" && cancelledWait.baseConfig_ == previous && cancelledWait.configWrites == 1);
    now = 1000; BackendAgent cancelledAverage;
    cancelFlag = &cancelledAverage.workflowCancelRequested_; cancelAt = 8000;
    assert(!cancelledAverage.runAutoBaseWorkflow(fullRequest.as<JsonObject>()));
    assert(cancelledAverage.phase == "stopped" && cancelledAverage.baseConfig_ == previous && cancelledAverage.configWrites == 1);
    now = 1000; BackendAgent cancelledRestoreFailure; cancelledRestoreFailure.receiverOk = false;
    cancelFlag = &cancelledRestoreFailure.workflowCancelRequested_; cancelAt = 2000;
    assert(!cancelledRestoreFailure.runAutoBaseWorkflow(fullRequest.as<JsonObject>()));
    assert(cancelledRestoreFailure.phase == "failed" && cancelledRestoreFailure.baseConfig_ == previous);
    finalResult.clear(); assert(!deserializeJson(finalResult, cancelledRestoreFailure.phaseDetails));
    assert(finalResult["cleanup_error"] == "could not safely restore base/NTRIP state");
    cancelFlag = nullptr; cancelAt = 0; fullRequest.remove("timeout");
    now = 1000; disconnectAt = 0;
    BackendAgent allocationFailure; allocationFailure.failFinalResult = true;
    assert(!allocationFailure.runAutoBaseWorkflow(fullRequest.as<JsonObject>()));
    assert(allocationFailure.phase == "failed" && allocationFailure.baseConfig_ == previous && allocationFailure.configWrites == 1);
    now = 1000;
    BackendAgent persistenceFailure; persistenceFailure.saveOk = false;
    assert(!persistenceFailure.runAutoBaseWorkflow(fullRequest.as<JsonObject>()));
    assert(persistenceFailure.phase == "failed" && persistenceFailure.baseConfig_ == previous && persistenceFailure.configWrites == 2);
    DynamicJsonDocument referenceRequest(512);
    referenceRequest["reference_coords"]["lat"] = 21;
    referenceRequest["reference_coords"]["lon"] = 105;
    referenceRequest["reference_coords"]["alt"] = 10;
    referenceRequest["ip"] = "other-caster.example"; referenceRequest["port"] = 2101;
    referenceRequest["user"] = "user"; referenceRequest["password"] = "password"; referenceRequest["mountpoint"] = "station";
    referenceRequest["samples"] = 5;
    now = 1000; BackendAgent referenceRoverFailure; referenceRoverFailure.roverModeOk = false;
    assert(!referenceRoverFailure.runReferenceCheckWorkflow(referenceRequest.as<JsonObject>()));
    assert(referenceRoverFailure.phase == "reference_check_failed" && referenceRoverFailure.configWrites == 1);
    now = 1000; BackendAgent referenceCasterFailure; referenceCasterFailure.referenceRoverOk = false;
    assert(!referenceCasterFailure.runReferenceCheckWorkflow(referenceRequest.as<JsonObject>()));
    assert(referenceCasterFailure.phase == "reference_check_failed" && referenceCasterFailure.baseConfig_ == previous && referenceCasterFailure.configWrites == 1);
    now = 1000; BackendAgent reference;
    assert(reference.runReferenceCheckWorkflow(referenceRequest.as<JsonObject>()));
    assert(reference.phase == "reference_check_completed" && reference.baseConfig_ == previous && reference.configWrites == 1);
    finalResult.clear(); assert(!deserializeJson(finalResult, reference.phaseDetails));
    assert(finalResult["sample_count"] == 5 && finalResult["delta_n_m"] == 0 && finalResult["delta_e_m"] == 0);
    referenceRequest["reference_coords"]["lat"] = 91; BackendAgent invalidReference;
    assert(!invalidReference.runReferenceCheckWorkflow(referenceRequest.as<JsonObject>()) && invalidReference.configWrites == 0);
    referenceRequest["reference_coords"]["lat"] = 21;
    now = 1000; disconnectAt = 3000; BackendAgent referenceDisconnected;
    assert(!referenceDisconnected.runReferenceCheckWorkflow(referenceRequest.as<JsonObject>()));
    assert(referenceDisconnected.phase == "reference_check_failed" && referenceDisconnected.baseConfig_ == previous && referenceDisconnected.configWrites == 1);
    now = 1000; disconnectAt = 0; hasFixed = false;
    BackendAgent referenceNoFix;
    assert(!referenceNoFix.runReferenceCheckWorkflow(referenceRequest.as<JsonObject>()));
    assert(referenceNoFix.phase == "reference_check_failed" && referenceNoFix.baseConfig_ == previous && referenceNoFix.configWrites == 1);
    hasFixed = true; now = 1000; invalidSamplesAt = 1000;
    BackendAgent referenceNoSamples;
    assert(!referenceNoSamples.runReferenceCheckWorkflow(referenceRequest.as<JsonObject>()));
    assert(referenceNoSamples.phase == "reference_check_failed" && referenceNoSamples.baseConfig_ == previous && referenceNoSamples.configWrites == 1);
    invalidSamplesAt = 0; now = 1000; BackendAgent referenceCancelled;
    cancelFlag = &referenceCancelled.workflowCancelRequested_; cancelAt = 2000;
    assert(!referenceCancelled.runReferenceCheckWorkflow(referenceRequest.as<JsonObject>()));
    assert(referenceCancelled.phase == "stopped" && referenceCancelled.baseConfig_ == previous && referenceCancelled.configWrites == 1);
    cancelFlag = nullptr; cancelAt = 0;
}
'''
with tempfile.TemporaryDirectory(prefix='auto-base-transform-') as directory:
    path = Path(directory)
    agent_path = root / 'src/functions/backend/Backend_Agent.cpp'
    workflow_path = root / 'src/functions/backend/Backend_Agent_Workflows.cpp'
    (path / 'check.cpp').write_text(harness + mapped(workflow_path, datum_report) + mapped(agent_path, json_bool) +
                                    '#define buildAutoBaseResult buildRealAutoBaseResult\n' + mapped(workflow_path, result_method) +
                                    '#undef buildAutoBaseResult\n' + mapped(workflow_path, location_method) + method +
                                    '#define completeAutoBaseSetup completeAutoBaseSetupFull\n' + mapped(workflow_path, full_method) +
                                    '#undef completeAutoBaseSetup\n' + mapped(workflow_path, auto_config) +
                                    mapped(workflow_path, sampling) + '#define completeAutoBaseSetup completeAutoBaseSetupFull\n' +
                                    mapped(workflow_path, run_method) + '#undef completeAutoBaseSetup\n' + mapped(workflow_path, reference_config) +
                                    mapped(workflow_path, reference_methods) + candidate + checks)
    compile_cpp(['c++', '-std=c++17', '-Wall', '-Wextra', '-Werror', '-fsanitize=address,undefined',
                    '-I' + str(root / 'test/host'), '-I' + str(root / 'include'), '-I' + str(root / '.pio/libdeps/tdm240x_dev_general/ArduinoJson/src'),
                    str(path / 'check.cpp'), '-o', str(path / 'check')], check=True)
    run_cpp([str(path / 'check')], check=True)
print('PASS: Auto Base and reference workflows, sampling, conversion and failure recovery')
