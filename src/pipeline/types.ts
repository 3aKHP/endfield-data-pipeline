export interface TableDatasetItem {
  vfsPath: string;
  outPath: string;
  required: boolean;
}

export interface I18nDatasetItem {
  lang: string;
  vfsPath: string;
  outPath: string;
  required: boolean;
}

export interface DatasetsConfig {
  schemaVersion: number;
  vfsGroup: {
    table: string;
  };
  tables: TableDatasetItem[];
  i18n: I18nDatasetItem[];
  worldview: TableDatasetItem[];
  storySources: TableDatasetItem[];
}

export interface KeyProbe {
  file: string;
  keys?: string[];
  minEntries?: number;
}

export interface ProbesConfig {
  schemaVersion: number;
  minRecordCounts: Record<string, number>;
  minStoryScenes?: number;
  keyProbes: KeyProbe[];
}

export interface CheckState {
  checkedAt: string;
  gameVersion: string;
  clientVersion: string;
  resVersion: string;
  tag: string;
  mainResourcePath: string;
  mainResourceVersion: string;
  tableBlcPath: string;
  tableBlcMd5: string;
  tableBlcSize: number;
  fingerprintAlgorithm: string;
  contentFingerprint: string;
  latestPublishedTag: string | null;
  latestPublishedFingerprint: string | null;
  status: "up_to_date" | "update_available" | "content_drift";
}

export interface MergeStats {
  baselineTag: string | null;
  filesMerged: number;
  entriesAdded: number;
  entriesUpdated: number;
  entriesRetainedFromBaseline: number;
}

export interface StoryBuildStats {
  totalScenes: number;
  totalLines: number;
  totalActors: number;
  byDomain: Record<string, number>;
}

export interface ManifestAsset {
  name: string;
  size: number;
  sha256: string;
}

export interface PipelineManifest {
  schemaVersion: number;
  pipeline: {
    name: string;
    version: string;
  };
  builtAt: string;
  source: {
    region: "CN";
    platform: "Windows";
    gameVersion: string;
    clientVersion: string;
    resVersion: string;
    mainResourceVersion: string;
    fingerprintAlgorithm: string;
    contentFingerprint: string;
  };
  publicationRevision: number;
  tag: string;
  merge: MergeStats;
  story?: StoryBuildStats;
  recordCounts: Record<string, number>;
  assets: ManifestAsset[];
}
