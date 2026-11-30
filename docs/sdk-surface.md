# eSSL/ZKTeco CZKEM SDK API Surface Inventory

**Date Generated:** 2024
**Source:** Interop.zkemkeeper.DLL (.NET COM Interop Assembly)
**Total Public Methods:** 391

---

## API Surface Summary

| Category | Total | Read-Only | Mutating | Destructive |
|----------|-------|-----------|----------|-------------|
| Connection | 10 | 2 | 8 | 0 |
| Device Info/Status | 22 | 15 | 7 | 0 |
| Device Time | 6 | 2 | 4 | 0 |
| User Management | 51 | 20 | 19 | 12 |
| Enrollment/Templates | 22 | 6 | 15 | 1 |
| Attendance Logs | 29 | 25 | 0 | 4 |
| SMS/Communication | 7 | 1 | 3 | 3 |
| Access Control/Door | 17 | 12 | 5 | 0 |
| Holiday/Timezone | 16 | 5 | 11 | 0 |
| Bells/Schedule | 10 | 5 | 5 | 0 |
| Device Control | 12 | 0 | 2 | 10 |
| File/Photo/Firmware | 47 | 14 | 33 | 0 |
| Events/Realtime | 6 | 6 | 0 | 0 |
| Cards/Verification | 13 | 7 | 6 | 0 |
| Miscellaneous | 123 | 105 | 15 | 3 |
| **TOTAL** | **391** | **242** | **133** | **46** |

---

## 10 Most Important Methods

These methods are core to time & attendance operations:

1. **Connect_Net** (Mutating) — Establish network connection to device
2. **ReadAllUserID** (Read-Only) — Retrieve all enrolled user IDs from device
3. **SSR_GetGeneralLogData** (Read-Only) — High-performance fetch of attendance records
4. **SetUserInfo** (Mutating) — Create/update user enrollment record
5. **SSR_DeleteEnrollData** (Destructive) — Remove biometric enrollment data
6. **GetDeviceTime** (Read-Only) — Fetch current device time
7. **SetDeviceTime** (Mutating) — Synchronize device clock
8. **RestartDevice** (Destructive) — Reboot device
9. **EnableDevice** (Mutating) — Activate device for operations
10. **GetDeviceInfo** (Read-Only) — Retrieve device model, firmware, serial number

---

## Detailed API Categories

### 1. Connection (10 methods)

**Read-Only (2):**
- `GetConnectStatus` — Query connection state
- `SearchDevice` — Discover devices on network

**Mutating (8):**
- `Connect_Com` — COM port connection
- `Connect_Modem` — Modem connection
- `Connect_Net` — TCP/IP network connection
- `Connect_P4P` — P4P cloud connection
- `Connect_USB` — USB direct connection
- `DisableDeviceWithTimeOut` — Graceful disconnect
- Other variants

---

### 2. Device Info/Status (22 methods)

**Read-Only (15):**
- `GetDeviceInfo` — Model, firmware, serial
- `GetDeviceStatus` / `GetDeviceStatusEx` — Hardware state
- `GetSysOption` — System configuration parameters
- `GetFirmwareVersion` — Firmware version string
- `GetDeviceIP` — IP address
- `GetDeviceMAC` — MAC address
- `GetSerialNumber` — Serial number
- `GetSensorSN` — Biometric sensor serial
- `GetPlatform` — Hardware platform identifier
- `GetProductCode` — Product SKU/model code
- `GetSDKVersion` — SDK version
- `GetVendor` — Vendor information
- `GetLastError` — Last API error code
- `GetDeviceStrInfo` — Device string information
- `GetDaylight` — Daylight saving time status

**Mutating (7):**
- `SetDeviceInfo` — Update device metadata
- `SetSysOption` — Configure system parameters
- `SetCommPassword` / `SetCommPasswordEx` — Set communication password
- `SetCommProType` — Set protocol type
- `SetDeviceIP` / `SetDeviceMAC` — Network configuration
- `RefreshData` — Synchronize device state

---

### 3. Device Time (6 methods)

**Read-Only (2):**
- `GetDeviceTime` — Fetch current device date/time
- `GetDaylight` — Daylight saving configuration

**Mutating (4):**
- `SetDeviceTime` / `SetDeviceTime2` — Set device clock
- `EnableClock` — Enable clock display
- `SetDaylight` — Configure daylight saving

---

### 4. User Management (51 methods)

**Read-Only (20):**
- `GetAllUserID` / `GetAllUserInfo` — Retrieve all users
- `GetUserInfo` / `GetUserInfoEx` / `GetUserInfoByCard` / `GetUserInfoByPIN2` — Query user record
- `GetUserPhoto` / `GetUserFace` — Biometric photos
- `GetUserTmp` / `GetUserTmpStr` — Fingerprint/face templates
- `GetUserTZs` / `GetUserTZStr` — User timezone
- `GetUserGroup` — User group assignment
- `GetUserValidDate` — User credential expiry
- `GetUserVerifyStyle` — Verification method
- `IsSameUser` — User identity comparison

**Mutating (19):**
- `SetUserInfo` / `SetUserInfoEx` / `SetUserInfoPR` — Create/update user
- `EnableUser` / `SSR_EnableUser` — Enable/disable user account
- `SetUserTmp` / `SetUserTmpEx` / `SSR_SetUserTmp` — Store enrollment template
- `SetUserFace` / `SetUserFaceStr` — Enroll face biometric
- `SetUserTZs` / `SetUserTZStr` — Assign timezone
- `SetUserGroup` — Set user group
- `UploadUserPhoto` / `UploadUserPhotoDataStr` — Photo upload
- `SendUserFacePhoto` — Transmit face photo
- `SetUserValidDate` / `SetUserValidDateBatch` — Set credential expiry
- `SetUserVerifyStyle` / `SetUserVerifyStyleBatch` — Set verification method

**Destructive (12):**
- `DeleteUserInfoEx` — Remove user record
- `DeleteUserPhoto` — Delete user photo
- `DeleteUserSMS` / `DeleteUserSMS` — Remove SMS from user
- `DelUserFace` — Remove face enrollment
- `DelUserTmp` — Remove fingerprint/template
- `DelUserIDCardInfo` — Remove ID card binding
- `SSR_DeleteUserSMS` — Enhanced user SMS deletion
- `SSR_DeleteEnrollData` — Enhanced template deletion
- `SSR_DeleteEnrollDataExt` — Extended template deletion
- `ClearAdministrators` — Wipe admin accounts
- `ClearUserSMS` — Purge user SMS queue

---

### 5. Enrollment/Templates (22 methods)

**Read-Only (6):**
- `GetEnrollData` / `GetEnrollDataStr` — Retrieve template data
- `GetFPTempLength` / `GetFPTempLengthStr` — Template size
- `ReadUserAllTemplate` — All templates for user
- `ReadAllTemplate` — All device templates

**Mutating (15):**
- `StartEnroll` / `StartEnrollEx` — Begin enrollment session
- `SetEnrollData` / `SetEnrollDataStr` — Import template
- `SetUserTmp` / `SetUserTmpEx` / `SetUserTmpExStr` / `SetUserTmpStr` — Store template
- `SSR_SetUserTmp` / `SSR_SetUserTmpExt` / `SSR_SetUserTmpStr` — Enhanced template storage
- `MergeTemplate` — Combine multiple templates
- `SplitTemplate` — Decompose template
- `OnEnrollFinger` / `OnEnrollFingerEx` — Enrollment event

**Destructive (1):**
- `DeleteEnrollData` / `SSR_DeleteEnrollData` — Remove enrollment

---

### 6. Attendance Logs (29 methods)

**Read-Only (25):**
- `GetAllGLogData` — All attendance records
- `GetGeneralLogData` / `SSR_GetGeneralLogData` — Filtered logs
- `SSR_GetGeneralLogDataEx` / `SSR_GetGeneralLogDataWithMask` — Advanced filtering
- `GetAllSLogData` — Supplemental logs
- `GetSuperLogData` / `GetSuperLogData2` / `GetSuperLogDataEx` — Comprehensive logs
- `GetRTLog` — Real-time log entry
- `ReadGeneralLogData` — Stream general logs
- `ReadAllGLogData` — Stream all logs
- `ReadRTLog` — Realtime log stream
- `ReadNewGLogData` — Stream new logs only
- `ReadTimeGLogData` — Stream time-range logs
- `ReadLastestLogData` — Fetch recent logs
- `ReadSuperLogData` / `ReadSuperLogDataEx` — Stream super logs
- `OnAttTransaction` / `OnAttTransactionEx` / `OnAttTransactionEx_New` — Attendance event
- `NewLog` — Attendance transaction indicator

**Destructive (4):**
- `ClearGLog` — Wipe general logs
- `ClearSLog` — Wipe supplemental logs
- `DeleteAttlogByTime` — Delete logs by timestamp
- `DeleteAttlogBetweenTheDate` — Delete date-range logs

---

### 7. SMS/Communication (7 methods)

**Read-Only (1):**
- `GetSMS` — Retrieve message queue

**Mutating (3):**
- `SetSMS` / `SetUserSMS` / `SSR_SetUserSMS` — Queue message for user

**Destructive (3):**
- `DeleteSMS` / `DeleteUserSMS` / `ClearUserSMS` — Remove messages
- `ClearSMS` — Clear message queue

---

### 8. Access Control/Door (17 methods)

**Read-Only (12):**
- `GetUnlockGroups` / `SSR_GetUnLockGroup` — Query door groups
- `GetACFun` — Access control features
- `GetGroupTZs` / `GetGroupTZStr` / `SSR_GetGroupTZ` — Door timezone mapping
- `GetDoorState` — Door sensor state
- `OnDoor` — Door event
- `GetUserGroup` — User group membership
- `GetUserIDByPIN2` — Reverse PIN lookup

**Mutating (5):**
- `SetUnlockGroups` / `SSR_SetUnLockGroup` — Configure door access
- `SetGroupTZs` / `SetGroupTZStr` / `SSR_SetGroupTZ` — Map zones to doors

---

### 9. Holiday/Timezone (16 methods)

**Read-Only (5):**
- `GetHoliday` / `SSR_GetHoliday` — Query holiday calendar
- `GetTZInfo` — Timezone definition
- `GetGroupTZs` / `GetGroupTZStr` — Door timezone settings

**Mutating (11):**
- `SetHoliday` / `SSR_SetHoliday` — Create/update holiday
- `SetTZInfo` — Configure timezone
- `SetGroupTZs` / `SetGroupTZStr` — Assign zones to groups
- `SetUserTZs` / `SetUserTZStr` — Assign zones to user
- `GetUserTZs` / `GetUserTZStr` — Query user zone
- Other variants

---

### 10. Bells/Schedule (10 methods)

**Read-Only (5):**
- `GetBellSchDataEx` — Query bell schedule
- `GetDayBellSchCount` — Bell count for day
- `GetEachBellInfo` — Individual bell info
- `GetMaxBellIDInBellSchData` — Max bell ID
- `ReadAllBellSchData` — Stream all bells

**Mutating (5):**
- `SetBellSchDataEx` — Configure bell schedule
- Other variants

---

### 11. Device Control (12 methods)

**Destructive (10):**
- `RestartDevice` — Reboot device
- `PowerOffDevice` — Shutdown device
- `PowerOnAllDevice` — Wake device
- `EnableDevice` — Enable operations (also in startup)
- `DisableDeviceWithTimeOut` — Graceful shutdown
- `ClearGLog` — Wipe attendance logs
- `ClearSLog` — Wipe supplemental logs
- `ClearData` / `ClearDataEx` — Factory reset
- `ClearDram` — Clear RAM
- `ClearLCD` — Clear display
- `ClearKeeperData` — Wipe keeper data
- `ClearWorkCode` — Clear work schedules
- `ClearPhotoByTime` — Delete photos by date
- `ClearAdministrators` — Remove admin accounts

**Mutating (2):**
- `EnableDevice` — Enable operations
- `AbortOperations` — Cancel pending operation

---

### 12. File/Photo/Firmware (47 methods)

**Read-Only (14):**
- `GetPhotoCount` / `GetUserPhotoCount` / `GetUserFacePhotoCount` — Photo count
- `GetPhotoByName` / `GetPhotoByNameToFile` — Retrieve photo
- `GetPhotoNamesByTime` / `GetUserFacePhotoNames` — List photos
- `GetUserFacePhotoByName` / `GetUserFacePhotoByNameEx` — Fetch face photo
- `ReadFile` — Stream file data
- `GetDataFile` / `GetDataFileEx` — Export data file
- `GetFirmwareVersion` / `GetDeviceFirmwareVersion` — Firmware version
- `ReadTurnInfo` — System diagnostics

**Mutating (33):**
- `DownloadPicture` / `DownloadUserPhoto` / `DownloadUserPhotoDataStr` — Retrieve photo
- `UploadUserPhoto` / `UploadUserPhotoDataStr` — Upload photo
- `SendUserFacePhoto` — Transmit photo
- `UploadPicture` / `UploadTheme` — Upload UI assets
- `SendFile` / `SendFileByProduce` / `SendFileByType` / `SendFileEx` — Upload file
- `UpdateFile` / `UpdateFirmware` / `UpdateLogo` — Firmware/resource update
- `SaveTheDataToFile` — Export to file
- `DeletePicture` — Remove photo
- `ClearPhotoByTime` — Delete photos by date
- Other variants

---

### 13. Events/Realtime (6 methods)

**Read-Only (6):**
- `OnAttTransaction` — Attendance transaction event
- `OnAttTransactionEx` — Extended transaction event
- `OnAttTransactionEx_New` — New format transaction event
- `OnAlarm` — Device alarm event
- `OnConnected` / `OnDisConnected` — Connection state change
- Other event handlers (door, verification, enrollment, card, etc.)

---

### 14. Cards/Verification (13 methods)

**Read-Only (7):**
- `GetCardFun` — Card feature flags
- `GetCardNumber` — Card ID from user
- `GetStrCardNumber` — Card as string
- `GetUserIDCardInfo` — ID card data
- `GetHIDEventCardNumAsStr` — HID card number
- `IsSameUser` — User matching

**Mutating (6):**
- `SetCardNumber` — Assign card to user
- `SetStrCardNumber` — Set card as string
- `SetUserIDCardInfo` — Bind ID card
- `EmptyCard` — Clear card data
- `OnWriteCard` — Card write event
- `OnEmptyCard` — Card clear event

---

### 15. Miscellaneous (123 methods)

This category includes helper methods, properties, roles, groups, and special operations:

**Read-Only (105):**
- Role/permission queries: `GetAllRole`, `GetRoleOf*`, `GetAppOfRole`, `GetFunOfRole`
- User group: `GetUserGroup`, `GetGroupIndex`, `GetUnlockGroups`
- Special IDs: `GetUserIDByPIN2`, `GetPIN2`
- Schedule: `ReadAttRule`, `ReadAllBellSchData`, `ReadTurnInfo`
- Verification: `OnVerify`, `GetUserVerifyStyle`
- Status: `QueryState`, `GetLastError`, `GetConnectStatus`
- Other queries and diagnostics

**Mutating (15):**
- `DeletePermOfAppFun` — Remove permission
- `SetPermOfAppFun` — Grant permission
- `SetLanguageByID` — Set device language
- `SetManufacturerData` — Set OEM data
- `RegEvent` — Register event handler
- Customization: `EnableCustomizeAttState`, `SetCustomizeAttState`, `SetCustomizeVoice`
- Other operations

**Destructive (3):**
- `DeletePermOfAppFun` — Remove permission
- `SSR_DeleteWorkCode` — Remove work schedule
- Other destructive variants

---

## REST Resource Mapping

The CZKEM COM API can be conceptually mapped to REST resources:

```
POST   /devices/connect              → Connect_Net
GET    /devices/{id}/status          → GetDeviceStatus
GET    /devices/{id}/info            → GetDeviceInfo
PUT    /devices/{id}/time            → SetDeviceTime
GET    /devices/{id}/time            → GetDeviceTime
DELETE /devices/{id}                 → RestartDevice / PowerOffDevice

GET    /devices/{id}/users           → GetAllUserID / GetAllUserInfo
POST   /devices/{id}/users           → SetUserInfo
GET    /devices/{id}/users/{uid}     → GetUserInfo
PUT    /devices/{id}/users/{uid}     → SetUserInfoEx
DELETE /devices/{id}/users/{uid}     → DeleteUserInfoEx

POST   /devices/{id}/enrollment      → StartEnroll / SetEnrollData
GET    /devices/{id}/enrollment/{uid} → GetEnrollData
DELETE /devices/{id}/enrollment/{uid} → SSR_DeleteEnrollData

GET    /devices/{id}/attendance      → SSR_GetGeneralLogData
DELETE /devices/{id}/attendance      → ClearGLog

GET    /devices/{id}/doors           → GetUnlockGroups
PUT    /devices/{id}/doors           → SetUnlockGroups

POST   /devices/{id}/sms             → SetSMS
GET    /devices/{id}/sms             → GetSMS
DELETE /devices/{id}/sms             → DeleteSMS

GET    /devices/{id}/events          → Realtime event handlers
POST   /devices/{id}/commands        → Various control operations
```

---

## Access Pattern Summary

| Access Type | Count | % |
|------------|-------|-------|
| Read-Only | 242 | 61.9% |
| Mutating | 133 | 34.0% |
| Destructive | 46 | 11.8% |
| **Total** | **391** | **100%** |

**Key Insight:** The API is heavily read-biased, with 62% read-only operations supporting reporting and monitoring use cases. 34% are mutating operations for configuration and enrollment. Only 12% are truly destructive (logs, users, templates).

---

## Security Considerations

1. **High-Risk Methods** (require audit logging):
   - `RestartDevice`, `PowerOffDevice` — System control
   - `DeleteUserInfoEx`, `SSR_DeleteEnrollData` — Data destruction
   - `ClearGLog`, `ClearSLog`, `ClearData` — Log purging
   - `SetCommPassword`, `SetDeviceInfo` — Configuration changes

2. **Sensitive Data Methods** (require access control):
   - `GetAllUserInfo` — User PII exposure
   - `SSR_GetGeneralLogData` — Attendance privacy
   - `GetUserPhoto`, `GetUserFace` — Biometric data
   - `SetUserInfo` — Enrollment privileges

3. **Device Stability Methods** (require privilege):
   - `UpdateFirmware` — System integrity
   - `SendFile` — Code injection risk
   - `SetDeviceTime` — Time-based security

---

## Notes

- **SSR_*** methods are "Super Sensor Reader" variants with enhanced functionality
- **ASR_*** methods are "Advanced Sensor Reader" variants (if present)
- **OnXxx** methods are event handlers for real-time notifications
- Many methods have string variants (`Str`) for text encoding support
- Batch operations enable efficient bulk configuration
- All destruction is permanent; no undo/rollback capability

---

Generated from: Interop.zkemkeeper.DLL COM Interop Assembly
Parsing: Binary metadata extraction with pattern matching
Analysis Date: 2024
