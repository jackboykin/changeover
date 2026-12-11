export interface GQLHeaders {
  clientId: string;
  deviceId: string | null;
  authorization: string | null;
  integrity: string | null;
  version: string | null;
  session: string | null;
  accessTokenHash: string | null;
}

export interface StreamVariant {
  url: string;
  resolution: string;
  width: number;
  height: number;
  frameRate: number;
  codecs: string;
}

export interface ChannelStreamInfo {
  channelName: string;
  lastSeenAt: number;
  isUsherV2: boolean;
  usherParams: string;
  variants: Record<string, StreamVariant>;
  break: AdBreak | null;
}

export interface QualitySnapshot {
  prev: IVSQuality | null;
  wasAuto: boolean | null;
}

export interface AdBreak {
  id: number;
  startedAt: number;
  codec: string;
  seam: boolean;
  handBack: QualitySnapshot | null;
  // Ad segments served without a backup, which the hooks answer with empty video.
  segments: Set<string>;
  missed: boolean;
  polls: number;
  backupHits: number;
  backupMisses: number;
}

export type WorkerMessage =
  | { key: 'WorkerReady' }
  | { key: 'M3U8Request'; id: string; url: string; text: string; isMaster: boolean }
  | { key: 'TraceEvent'; cat: string; ev: string; data?: Record<string, unknown> };

export interface MainToWorkerMessage {
  key: 'M3U8Response';
  id: string;
  text: string;
  adUrls?: string[];
}

export interface IVSQuality {
  name?: string;
  codecs?: string;
  width?: number;
  height?: number;
}

export interface IVSPlayer {
  load: (url?: string) => void;
  getPath: () => string;
  play: () => void;
  isPaused?: () => boolean;
  getState?: () => string;
  getQuality?: () => IVSQuality | null | undefined;
  getQualities?: () => IVSQuality[];
  setQuality?: (quality: IVSQuality, adaptive?: boolean) => void;
  isAutoQualityMode?: () => boolean;
  getDuration?: () => number;
  isLiveLowLatency?: () => boolean;
  addEventListener?: (type: string, listener: () => void) => void;
  setAutoQualityMode?: (enabled: boolean) => void;
}
