export const notificationSoundOptions = {
  system: "系统默认", none: "无声", "two-tone": "双音", bong: "钟声",
  thump: "低鼓", blip: "短音", sonar: "声呐", blop: "气泡",
  ding: "叮", clack: "敲击", beep: "哔声",
} as const;

export type CustomNotificationSound = { file: string; name: string };
export type NotificationSound = {
  id: keyof typeof notificationSoundOptions | "custom";
  volume: number;
  custom: CustomNotificationSound | null;
};
export const defaultNotificationSound: NotificationSound = { id: "system", volume: 100, custom: null };
export type NotificationAudio = { bytes: Uint8Array<ArrayBuffer>; mime: string; volume: number };
