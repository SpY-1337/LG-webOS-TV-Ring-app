export function appinfo() {
  return {
    id: 'com.family.ringtv',
    version: '1.0.0',
    vendor: 'Family',
    type: 'web',
    main: 'index.html',
    title: 'Ring',
    icon: 'icon.png',
    largeIcon: 'largeIcon.png',
    resolution: '1920x1080',
    bgColor: '#121212',
    disableBackHistoryAPI: true,
    // Access Control Groups (read from webOS TV 26 Re:New, required from webOS TV 27; older TVs
    // ignore the field; an in-app service's calls are declared here). Re-checked against LG's ACG
    // guide on 2026-10-26: the Hue and alerts services hold activities (activity.operation); the
    // alerts service keeps the Ring login, the SSAP key and the alert settings in a DB8 kind of its
    // own (database.operation). Its notifications need none: createToast is not in the guide's list,
    // and the alert is made over SSAP (not Luna). The doorbell bar over other apps (Task 8): the
    // service launches the bar app (applicationManager/launch, application.launcher), asks whether
    // the bar app is installed (applicationManager/getAppLoadStatus, application.query) and reads the
    // firmware version for the bar's check (systemproperty getSystemInfo, systemconfig.query). Its
    // check of the TV's power state (tvpower getPowerState) is not in the guide, so it has no group;
    // a TV that refuses it is shown in status.power and the screen counts as on. The page calls
    // only its own services.
    requiredACG: ['activity.operation', 'application.launcher', 'application.query', 'database.operation', 'systemconfig.query'],
  };
}
