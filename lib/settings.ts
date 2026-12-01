import { eq } from "drizzle-orm";
import { db } from "@/db";
import { settings } from "@/db/schema";

export type Shop = {
  name: string;
  tagline: string;
  address: string;
  phone: string;
  /** The landline on his sheet, printed beside the mobile. */
  storePhone: string;
  email: string;
  instagram: string;
  billFooter: string;
  /** Collection and opening-hours terms, as printed along the foot of his own sheet. */
  terms: string;
};

const FALLBACK: Shop = {
  name: "ARSU",
  tagline: "Ethnic & Western Bespoke Studio",
  address: "",
  phone: "",
  storePhone: "",
  email: "",
  instagram: "",
  billFooter: "",
  terms: "",
};

export function getSettingsMap(): Record<string, string> {
  return Object.fromEntries(
    db.select().from(settings).all().map((row) => [row.key, row.value]),
  );
}

/** One setting by key, or "" if it has never been set. */
export function getSetting(key: string): string {
  const row = db.select().from(settings).where(eq(settings.key, key)).get();
  return row?.value ?? "";
}

/** The letterhead. Falls back to the studio name so a bill is never nameless. */
export function getShop(): Shop {
  const map = getSettingsMap();
  return {
    name: map.shop_name || FALLBACK.name,
    tagline: map.shop_tagline ?? FALLBACK.tagline,
    address: map.shop_address ?? FALLBACK.address,
    phone: map.shop_phone ?? FALLBACK.phone,
    storePhone: map.shop_store_phone ?? FALLBACK.storePhone,
    email: map.shop_email ?? FALLBACK.email,
    instagram: map.shop_instagram ?? FALLBACK.instagram,
    billFooter: map.bill_footer ?? FALLBACK.billFooter,
    terms: map.shop_terms ?? FALLBACK.terms,
  };
}

/* Re-exported for server callers. Client components must import them from
   lib/settings-fields directly — this module reaches the database. */
export { SETTING_KEYS, SETTING_LABELS } from "./settings-fields";
