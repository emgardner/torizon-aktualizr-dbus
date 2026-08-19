export const AKTUALIZR_DBUS = Object.freeze({
  serviceName: "org.uptane.Aktualizr",
  objectPath: "/org/uptane/aktualizr",
  interfaceName: "org.uptane.Aktualizr",
  propertiesInterfaceName: "org.freedesktop.DBus.Properties",
  properties: Object.freeze({
    consentRequired: "ConsentRequired",
    installUpdatesAutomatically: "InstallUpdatesAutomatically",
  }),
  methods: Object.freeze({
    cancel: "Cancel",
    checkForUpdates: "CheckForUpdates",
    consent: "Consent",
    offlineUpdate: "OfflineUpdate",
  }),
} as const);

