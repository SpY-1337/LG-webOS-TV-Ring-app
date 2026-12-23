import { appinfo } from '../../build/appinfo.mjs';

describe('appinfo.json', () => {
  it('declares the ACG groups its Luna calls need (required from webOS TV 27)', () => {
    // Re-checked against LG's ACG guide on 2026-10-26 (Task 4). The page calls only its own
    // services (plus webOSSystem launchParams/activate, not Luna). The Hue and alerts services
    // hold activities (activitymanager create/complete): activity.operation. The alerts service
    // keeps the Ring login, the SSAP key and the alert settings in DB8 (luna://com.webos.service.db):
    // database.operation. Notifications add none: createToast is not in the guide's list and the
    // alert goes over SSAP to ws://127.0.0.1:3000. The doorbell bar over other apps (Task 8): the
    // service launches the bar app (com.webos.applicationManager/launch, application.launcher), asks
    // whether it is installed (getAppLoadStatus, application.query) and reads the firmware version
    // (systemproperty getSystemInfo, systemconfig.query). An in-app service has no ACG declaration
    // of its own: the app declares for it.
    expect(appinfo().requiredACG).toEqual(['activity.operation', 'application.launcher', 'application.query', 'database.operation', 'systemconfig.query']);
  });
});
