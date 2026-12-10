import { DEFAULT_LOCALE } from "@stella/contracts/locales";
import {
  getEagerCatalog,
  translate,
  translateArray,
  translatePlural,
  type TranslateParams,
} from "./catalogs";

type Translator = (key: string, params?: TranslateParams) => string;
type PluralTranslator = (key: string, count: number, params?: TranslateParams) => string;
type ArrayTranslator = (key: string, params?: TranslateParams) => string[];

interface ActiveTranslators {
  t: Translator;
  tPlural: PluralTranslator;
  tArray: ArrayTranslator;
}

let active: ActiveTranslators = {
  t: (key, params) => translate(getEagerCatalog(DEFAULT_LOCALE), key, params),
  tPlural: (key, count, params) =>
    translatePlural(getEagerCatalog(DEFAULT_LOCALE), DEFAULT_LOCALE, key, count, params),
  tArray: (key, params) => translateArray(getEagerCatalog(DEFAULT_LOCALE), key, params),
};

export const translateNow: Translator = (key, params) => active.t(key, params);

export const translatePluralNow: PluralTranslator = (key, count, params) =>
  active.tPlural(key, count, params);

export const translateArrayNow: ArrayTranslator = (key, params) => active.tArray(key, params);

export const setActiveTranslators = (next: ActiveTranslators): void => {
  active = next;
};