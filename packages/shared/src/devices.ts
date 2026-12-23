export const DEVICE_OPERATING_SYSTEMS = ['windows', 'linux', 'darwin'] as const;
export type DeviceOperatingSystem = (typeof DEVICE_OPERATING_SYSTEMS)[number];
