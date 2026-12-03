export interface CatalogHashDocument<T = unknown> {
  readonly file?: string;
  readonly document: {
    readonly schemaVersion: 2;
    readonly suite: 'fixed' | 'sim';
    readonly chapter?: string;
    readonly order?: number;
    readonly title?: string;
    readonly cases: readonly T[];
  };
}

export interface CatalogHashInput<T = unknown> {
  readonly documents: readonly CatalogHashDocument<T>[];
  readonly cases?: readonly T[];
}

export function canonicalExecutableCatalog<T>(catalog: CatalogHashInput<T>): string;
export function executableCatalogHash<T>(catalog: CatalogHashInput<T>): string;
