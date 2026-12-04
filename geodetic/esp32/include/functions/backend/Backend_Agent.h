#ifndef BACKEND_AGENT_H
#define BACKEND_AGENT_H

#include <Arduino.h>
#include <ArduinoJson.h>
#include "functions/backend/Station_Lock.h"
#include "functions/gnss/gnss_cmd_builder.h"
#include "functions/gnss/Ubx_Base_Status.h"
#include "functions/gnss/Ubx_Navigation.h"
#include "functions/gnss/Unicore_Reply.h"
#include <freertos/FreeRTOS.h>
#include <freertos/queue.h>
#include <freertos/semphr.h>
#include <freertos/task.h>
#include <array>
#include <memory>
#include <vector>

class BackendAgentWebsocket;
class BackendAgent;
void initializeBackendGsmClient();
struct GnssTelemetrySnapshot;
struct Vn2000Datum;

struct BackendAgentIdentityState
{
    String serialNumber_;
    String agentState_ = "initializing";
    String deviceName_;
    String licenseToken_;
    String sensorType_ = "UNKNOWN";
    bool provisioned_ = false;
    StationLock stationLock_;
    bool licenseValid_ = false;
};

struct BackendAgentConfigState
{
    String lastCommandResult_ = "{}";
    String autoBaseProgress_ = "{}";
    String baseConfig_ = "{}";
    String serviceConfig_ = "{}";
    String nvsInventory_;
    uint32_t nvsInventoryMs_ = 0;
    String gnssVerification_;
    uint32_t gnssVerificationMs_ = 0;
    String receiverBaseReadback_ = R"({"state":"not_read","chip":"Unicorecomm","mode_kind":"unknown"})";
    String surveyInResult_ = "{}";
    String baseStartupState_ = "pending";
    String baseStartupError_;
    bool baseStartupAttempted_ = false;
};

struct BackendAgentControlState
{
    bool mqttConnected_ = false;
    bool websocketConnected_ = false;
    bool controlPlaneFailOpen_ = false;
    volatile bool statusDirty_ = false;
    volatile bool workflowCancelRequested_ = false;
    uint32_t lastStatusMs_ = 0;
    uint32_t firmwareSize_ = 0;
    bool statusPublishConfirmed_ = false;
    uint32_t lastChipProbeMs_ = 0;
    uint32_t controlPlaneArmedMs_ = 0;
    uint32_t lastControlCheckMs_ = 0;
    uint32_t lastMqttAckMs_ = 0;
    uint32_t lastWebsocketAckMs_ = 0;
    uint32_t recoveryStartedMs_ = 0;
    int32_t lastMqttAckSequence_ = -1;
    int32_t lastWebsocketAckSequence_ = -1;
    int32_t statusSequence_ = 0;
    int32_t failOpenEntrySequence_ = -1;
};

struct BackendAgentReceiverState
{
    uint32_t receiverBaseReadbackMs_ = 0;
    uint32_t receiverBaseReadbackRevision_ = 0;
    uint32_t lastReceiverPollMs_ = 0;
    String versionReadback_;
    String versionReadbackError_;
    uint32_t receiverInfoMs_ = 0;
    String satelliteReadback_;
    uint32_t satelliteReadbackMs_ = 0;
    UbxNavigation navigation_;
    UbxDop dop_;
    uint32_t navigationMs_ = 0;
    uint32_t dopMs_ = 0;
    float unicoreHorizontalSigma_ = 0;
    uint32_t unicoreQualityMs_ = 0;
};

struct BackendAgentSurveyState
{
    bool surveyInResultPending_ = false;
    bool surveyInReadbackReady_ = false;
    bool surveyInReadbackHasPosition_ = false;
    bool surveyInMonitoring_ = false;
    uint32_t surveyInStartedMs_ = 0;
    uint32_t surveyInTargetSeconds_ = 0;
    String statusBootId_;
};

struct BackendAgentRuntimeState
{
    QueueHandle_t autoBaseLocationQueue_ = nullptr;
    QueueHandle_t nmeaQueue_ = nullptr;
    QueueHandle_t rtcmQueue_ = nullptr;
    std::unique_ptr<BackendAgentWebsocket> websocket_;
    TaskHandle_t workflowTask_ = nullptr;
    String workflowKind_;
    String workflowPayload_;
};

struct BackendAgentWorkflowTypes
{
    struct AutoBaseLocationReply { static constexpr size_t capacity = 1536; std::array<char, capacity> json{}; };
    struct AutoBaseConfig {
        String host;
        uint16_t port = 0;
        String username;
        String password;
        String mountpoint;
        uint8_t ntripVersion = 0;
        uint32_t timeoutSeconds = 0;
        uint8_t fixedStreakRequired = 0;
    };
    struct AutoBaseResultInput {
        double finalLatitude = 0;
        double finalLongitude = 0;
        double finalAltitude = 0;
        double rawLatitude = 0;
        double rawLongitude = 0;
        double rawAltitude = 0;
        bool transformed = false;
        bool transportRestored = false;
        size_t sampleCount = 0;
        const char *projectionSource = "";
        const char *provinceCode = "";
        const char *provinceName = "";
        double centralMeridianDeg = 0;
        double scale = 0;
    };
    struct ReferenceCheckConfig {
        JsonObject reference;
        double referenceLatitude = 0;
        double referenceLongitude = 0;
        double referenceAltitude = 0;
        double restoreLatitude = 0;
        double restoreLongitude = 0;
        double restoreAltitude = 0;
        String host;
        uint16_t port = 0;
        String username;
        String password;
        String mountpoint;
        uint32_t timeoutSeconds = 0;
        uint16_t requestedSamples = 0;
    };
    struct StartupPosition {
        double latitude = 0.0;
        double longitude = 0.0;
        double altitude = 0.0;
        bool ellipsoid = false;
    };
    struct ProjectedPosition {
        double latitude;
        double longitude;
        double altitude;
        double northing = 0.0;
        double easting = 0.0;
        double projectedHeight = 0.0;
    };
};

class BackendAgentState
    : protected BackendAgentIdentityState,
      protected BackendAgentConfigState,
      protected BackendAgentControlState,
      protected BackendAgentReceiverState,
      protected BackendAgentSurveyState,
      protected BackendAgentRuntimeState,
      protected BackendAgentWorkflowTypes
{
};


class BackendAgentCore
{
private:
    BackendAgent *owner_ = nullptr;
protected:
    void setOwner(BackendAgent *owner) { owner_ = owner; }

    void saveDetectedChip(const char *chipType);
    bool probeUnicore(Stream &stream, String &identityLine) const;
    bool probeUblox(Stream &stream) const;
    bool probePassiveUblox(Stream &stream) const;
};

class BackendAgentTransport
{
private:
    BackendAgent *owner_ = nullptr;
protected:
    void setOwner(BackendAgent *owner) { owner_ = owner; }
    using AutoBaseLocationReply = BackendAgentWorkflowTypes::AutoBaseLocationReply;

    String normalAgentState() const;
    void setupWebsocket() const;
    void refreshWebsocket();
    void loopWebsocket() const;
    void drainDataQueues();
    void retryUnknownChipProbe();
    void evaluateControlPlaneFailover();
    void markStatusDirty();
    String statusTopic() const;
    String rawDataTopic() const;
    String commandTopic() const;
    String controlAckTopic() const;
    void handleWebsocketText(const String &message);
    void handleControlAck(const String &source, const String &message, bool retained);
};

class BackendAgentCommands
{
private:
    BackendAgent *owner_ = nullptr;
protected:
    void setOwner(BackendAgent *owner) { owner_ = owner; }
    using StartupPosition = BackendAgentWorkflowTypes::StartupPosition;

    void handleCommand(const String &source, const String &message);
    void executeCommand(const String &source, const String &command,
                        const String &commandId, JsonDocument &doc,
                        JsonObject payload);
    bool executeLicenseCommand(JsonObject payload, String &error, String &detail,
                               bool &restartAfterCommand);
    bool executeServiceConfigCommand(JsonObject payload, String &error, String &detail);
    bool prepareRawBaseConfig(JsonObject config, GnssCmdBuilder::GnssSensorType chip,
                              bool fixedBase, StartupPosition &expected, String &updatedConfig, String &error);
    bool executeRawCommand(JsonDocument &doc, JsonObject payload,
                           String &error, String &detail);
    bool saveNearestAutoBaseConfig(JsonObject payload, bool pending, String &error);
    bool executeAutoBaseCommand(JsonObject payload, String &error, String &detail);
    bool executeReferenceCheckCommand(JsonObject payload, String &error, String &detail);
    bool executeProvinceCommand(JsonObject payload, String &error, String &detail) const;
    bool executeBasicCommand(const String &command, JsonObject payload,
                             String &error, String &detail);
    bool executeStreamCommand(JsonObject payload, String &error, String &detail);
    bool executeStorageStatus(JsonObject payload, const String &commandId, String &error);
    bool executeVerifyGnssCommand(JsonObject payload, const String &commandId, String &error, String &detail);
    bool executeNvsCleanup(JsonObject payload, String &error, String &detail);
    bool executeBaseStatusCommand(String &error, String &detail);
    bool executeStopWorkflowCommand(String &error, String &detail);
    void finishCommand(const String &source, const String &command,
                       const String &commandId, bool success,
                       const String &error, const String &detail,
                       bool restartAfterCommand);
    bool applyLockCommand(JsonObjectConst payload, String &error);
    void recordCommandResult(const String &command, const String &source,
                             const String &status, const String &detail,
                             const String &commandId);
    void publishConfigState(const char *kind) const;
    bool applyServiceStreamCommand(JsonObject payload, String &error);
    bool executeRawCommands(JsonArray commands, String &error, const String &sensorType = String());
};

class BackendAgentGnss
{
private:
    BackendAgent *owner_ = nullptr;
protected:
    void setOwner(BackendAgent *owner) { owner_ = owner; }

    bool refreshReceiverReadback(String &error);
    bool refreshUbloxReadback(String &error);
    void updateUbloxSurveyState(const UbxBaseStatus &status);
    void logUbloxReadback(const UbxBaseStatus &status) const;
    void appendUbloxPosition(JsonDocument &doc, const UbxBaseStatus &status,
                             const String &mode);
    bool refreshUnicoreReadback(String &error);
    void saveSurveyResult(JsonObjectConst bestPosition, const String &mode);
    void pollGnssStatus();
    bool verifyGnssConfig(JsonObjectConst payload, const String &commandId, String &error);
    bool verifyUnicoreConfig(JsonObjectConst payload, const String &commandId, String &error);
};

class BackendAgentStartup
{
private:
    BackendAgent *owner_ = nullptr;
protected:
    void setOwner(BackendAgent *owner) { owner_ = owner; }
    using StartupPosition = BackendAgentWorkflowTypes::StartupPosition;

    void reconcileBaseStartupReadback();
    bool buildStartupCommands(JsonObjectConst base, GnssCmdBuilder::GnssSensorType detected,
                              bool restoreFixed, GnssCmdBuilder::CommandList &commands,
                              StartupPosition &position, String &error);
    bool verifyStartupReadback(GnssCmdBuilder::GnssSensorType detected, bool restoreFixed,
                               const StartupPosition &expected, String &error) const;
    void startBootAutoBaseWhenReady();
};

class BackendAgentStatus
{
private:
    BackendAgent *owner_ = nullptr;
protected:
    void setOwner(BackendAgent *owner) { owner_ = owner; }

    String buildStatusPayload();
    String buildLwtPayload() const;
    String statusForPayload(bool anyStream, bool onDemand) const;
    void appendStatusFields(JsonDocument &doc, const String &status,
                            const GnssTelemetrySnapshot &gnss, uint32_t nowMs,
                            const String &timestamp) const;
    void appendAutoBaseProgress(JsonDocument &doc, const GnssTelemetrySnapshot &gnss,
                                uint32_t nowMs) const;
    void appendSystemInfo(JsonDocument &doc, uint32_t nowMs,
                          const String &timestamp) const;
    void appendStartupInfo(JsonObject system) const;
    JsonObject appendSurveyInfo(JsonObject system, uint32_t nowMs) const;
    void appendReceiverReadback(JsonObject system, JsonObject survey) const;
    void appendResourceInfo(JsonObject system, const String &timestamp) const;
    void appendGnssStatus(JsonDocument &doc, const GnssTelemetrySnapshot &gnss,
                          uint32_t nowMs) const;
    void appendNtripStatus(JsonDocument &doc, const JsonObjectConst &service,
                           bool server1Active, bool server2Active) const;
    void appendTransportStatus(JsonDocument &doc, const GnssTelemetrySnapshot &gnss,
                               uint32_t nowMs, int32_t signal) const;
};

class BackendAgentStorage
{
private:
    BackendAgent *owner_ = nullptr;
protected:
    void setOwner(BackendAgent *owner) { owner_ = owner; }

    void loadPreferences();
    bool saveStatePreferences() const;
    void ensureDefaultServiceConfig();
};

class BackendAgentWorkflowRuntime
{
private:
    BackendAgent *owner_ = nullptr;
protected:
    void setOwner(BackendAgent *owner) { owner_ = owner; }
    using StartupPosition = BackendAgentWorkflowTypes::StartupPosition;

    bool startWorkflow(const String &kind, const String &payload);
    void runWorkflow();
    static void workflowTaskThunk(void *parameter);
    void requestWorkflowStop();
    bool writeGnssCommands(const GnssCmdBuilder::CommandList &commands);
    bool writeUnicoreCommand(const uint8_t *data, size_t length, String &error);
    bool waitForUnicoreReply(UnicoreReply &reply, bool written) const;
    void handleUnicoreAck(const UnicoreReply &reply, const uint8_t *data, size_t length);
    bool exchangeUbloxRoverCommand(const GnssCmdBuilder::Command &command, bool poll) const;
    bool configureUbloxRover() const;
    bool waitForRoverGga(uint32_t startedMs) const;
    void setWorkflowProgress(const String &phase, uint8_t step, uint8_t total,
                             const String &details = String());
    bool restartConfiguredNtrip(bool transportLocked = false) const;
    int loopNtripRoverLocked() const;
    bool stopNtripRoverLocked() const;
    bool restoreWorkflowBase(JsonObjectConst base);
    bool restoreSurveyInBase(JsonObjectConst base, GnssCmdBuilder::GnssSensorType chip, String &error);
};

class BackendAgentAutoBase
{
private:
    BackendAgent *owner_ = nullptr;
protected:
    void setOwner(BackendAgent *owner) { owner_ = owner; }
    using AutoBaseLocationReply = BackendAgentWorkflowTypes::AutoBaseLocationReply;
    using AutoBaseConfig = BackendAgentWorkflowTypes::AutoBaseConfig;
    using AutoBaseResultInput = BackendAgentWorkflowTypes::AutoBaseResultInput;
    using ProjectedPosition = BackendAgentWorkflowTypes::ProjectedPosition;

    bool runAutoBaseWorkflow(JsonObject payload);
    bool prepareAutoBaseConfig(JsonObject payload, AutoBaseConfig &config) const;
    bool startAutoBaseRover(const AutoBaseConfig &config, String &error,
                            String *selectedMountpoint = nullptr) const;
    bool waitForAutoBaseFix(uint32_t timeoutSeconds, uint8_t fixedStreakRequired,
                            bool &cancelled, String &failureReason, const String &sourceMountpoint);
    bool collectAutoBaseSamples(int configuredSamples, std::vector<double> &latitudes,
                                std::vector<double> &longitudes,
                                std::vector<double> &altitudes, bool &cancelled,
                                String &failureReason, const String &sourceMountpoint);
    bool completeAutoBaseSetup(JsonObject payload, const std::vector<double> &latitudes,
                               const std::vector<double> &longitudes,
                               const std::vector<double> &altitudes,
                               String &resultJson, String &failureReason, const String &sourceMountpoint);
    String buildAutoBaseResult(const AutoBaseResultInput &input, JsonObjectConst report) const;
    bool resolveAutoBaseLocation(double latitude, double longitude, double altitude,
                                 JsonDocument &location, String &failureReason);
    bool restoreAutoBaseAfterReview(JsonDocument &previousBase);
    bool prepareAutoBaseSnapshot(JsonDocument &previousBase) const;
    bool waitForAutoNearestPosition(uint32_t timeoutSeconds) const;
    bool startSurveyInFallback(JsonObject payload, JsonDocument &previousBase,
                               const String &startedBootId, const String &startedRequestId, String &failureReason);
    void finishAutoBaseWorkflow(JsonDocument &previousBase, bool hasSavedPrevious,
                                const String &selectedMountpoint, bool success,
                                bool cancelled, const String &reason);
    void appendAutoBaseReport(JsonDocument &report, JsonObject payload, const ProjectedPosition &result,
                              double rawLatitude, double rawLongitude, double rawAltitude,
                              const String &sourceMountpoint) const;
    bool applyAutoBasePosition(JsonDocument &report, const ProjectedPosition &result, size_t sampleCount,
                               const char *projectionSource, const String &provinceCode,
                               const String &provinceName, String &failureReason);
    bool transformAutoBasePosition(JsonObject payload, Vn2000Datum &datum, JsonDocument &location,
                                   ProjectedPosition &result, double &projectedHeight,
                                   const char *&projectionSource, String &failureReason);
};

class BackendAgentReferenceCheck
{
private:
    BackendAgent *owner_ = nullptr;
protected:
    void setOwner(BackendAgent *owner) { owner_ = owner; }
    using ReferenceCheckConfig = BackendAgentWorkflowTypes::ReferenceCheckConfig;

    bool runReferenceCheckWorkflow(JsonObject payload);
    bool prepareReferenceCheckConfig(JsonObject payload, ReferenceCheckConfig &config);
    bool startReferenceRover(const String &host, uint16_t port, const String &username,
                                    const String &password, const String &mountpoint, String &error) const;
    bool waitForReferenceFix(uint32_t timeoutSeconds, String &failureReason);
    bool collectReferenceSamples(uint16_t requestedSamples, std::vector<double> &latitudes,
                                 std::vector<double> &longitudes,
                                 std::vector<double> &altitudes, String &failureReason);
    String buildReferenceCheckResult(JsonObject reference, double measuredLatitude,
                                     double measuredLongitude, double measuredAltitude,
                                     size_t sampleCount) const;
};

class BackendAgent
    : private BackendAgentState,
      private BackendAgentCore,
      private BackendAgentTransport,
      private BackendAgentCommands,
      private BackendAgentGnss,
      private BackendAgentStartup,
      private BackendAgentStatus,
      private BackendAgentStorage,
      private BackendAgentWorkflowRuntime,
      private BackendAgentAutoBase,
      private BackendAgentReferenceCheck
{
public:
    BackendAgent();
    ~BackendAgent();
    void begin();
    bool initializeBaseAtBoot(GnssCmdBuilder::GnssSensorType detected);
    void loop();
    bool detectGnssChip(Stream &gnssStream, bool force = false);
    bool applyRoverMode();
    void setDetectedChipIfUnknown(const String &chipType);
    const String &sensorType() const { return sensorType_; }

    void onMqttConnected();
    void onMqttDisconnected();
    void onNetworkChanged();
    void onMqttMessage(const char *topic, const uint8_t *payload, size_t length);

    void enqueueNmea(const uint8_t *data, size_t length);
    void enqueueRtcm(const uint8_t *data, size_t length) const;

    void publishStatus(bool force = false);
    void setAgentState(const String &state);
    String lwtPayload() const;

    const String &serial() const { return serialNumber_; }
    bool isLocked() const { return stationLock_.locked(); }
    bool isServerLocked(uint8_t serverId) const { return stationLock_.locked(serverId); }
    bool isProvisioned() const { return provisioned_; }
    bool licenseValid() const { return licenseValid_; }
    bool baseStartupConfigured() const
    {
        return baseStartupState_ == "fixed_restored" || baseStartupState_ == "survey_started" || baseStartupState_ == "preserved" || baseStartupState_ == "configured";
    }
    bool mqttConnected() const;
    bool websocketConnected() const;
    bool controlPlaneFailOpen() const { return controlPlaneFailOpen_; }
    bool workflowActive() const { return workflowTask_ != nullptr; }

    String serviceConfigJson() const;

    // Resolve per-server stream activation from service settings and fail-open state.
    static bool effectiveStreamActive(const JsonObjectConst &service,
                                      uint8_t serverId,
                                      bool failOpen);

private:
    using AutoBaseLocationReply = BackendAgentState::AutoBaseLocationReply;
    using AutoBaseConfig = BackendAgentState::AutoBaseConfig;
    using AutoBaseResultInput = BackendAgentState::AutoBaseResultInput;
    using ReferenceCheckConfig = BackendAgentState::ReferenceCheckConfig;
    using StartupPosition = BackendAgentState::StartupPosition;
    using ProjectedPosition = BackendAgentState::ProjectedPosition;

    friend class BackendAgentWebsocket;
    friend class BackendAgentCore;
    friend class BackendAgentTransport;
    friend class BackendAgentCommands;
    friend class BackendAgentGnss;
    friend class BackendAgentStartup;
    friend class BackendAgentStatus;
    friend class BackendAgentStorage;
    friend class BackendAgentWorkflowRuntime;
    friend class BackendAgentAutoBase;
    friend class BackendAgentReferenceCheck;
};

BackendAgent &backendAgent();

// Expose device permissions and fail-open state to network transports.
bool backendDeviceLocked(uint8_t serverId = 0);
bool backendControlPlaneFailOpen();
bool backendDeviceProvisioned();
bool backendLicenseValid();
bool backendBaseStartupConfigured();

#endif // BACKEND_AGENT_H
