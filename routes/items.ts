import { g, s, db } from "../lib/db";
import { v4 } from "uuid";
import { bail, fail } from "../lib/utils";

// Items belong to the account whose list holds them. New and updated items
// also store ownerId, so an item can be checked even if a list was tampered
// with before this check existed (security audit H-1). Older items have no
// ownerId: they are trusted only while they sit in the caller's own list,
// and get ownerId filled in the next time the owner touches them.
const ownedByOther = (item: any, uid: string) =>
  !!item && typeof item.ownerId === "string" && item.ownerId !== uid;

export default {
  async list(req, res) {
    const {
      params: { id: uid },
    } = req;
    const items = [];
    for (const id of await db.lRange(`${uid}:items`, 0, -1)) {
      const item = await g(`item:${id}`);
      if (item && !ownedByOther(item, uid)) items.push(item);
      else if (!item) await db.lRem(`${uid}:items`, 0, id);
    }

    res.send(items);
  },

  async get(req, res) {
    const {
      params: { id },
    } = req;
    try {
      const item = await g(`item:${id}`);
      if (!item) fail("Item not found");
      res.send(item);
    } catch (e) {
      bail(res, e.message);
    }
  },

  async create(req, res) {
    const {
      body: item,
      user: { id },
    } = req;
    try {
      if (!item || typeof item !== "object") fail("Invalid item");
      if (!item.id) {
        item.id = v4();
        await db.lPush(`${id}:items`, item.id);
      } else {
        // Only the owner can change an existing item (security review M7).
        item.id = String(item.id);
        const owned = await db.lPos(`${id}:items`, item.id);
        if (owned === null || owned === undefined) fail("item not found");
        const existing = await g(`item:${item.id}`);
        if (ownedByOther(existing, id)) fail("item not found");
      }
      item.ownerId = id;

      if (!parseFloat(item.price)) fail("Invalid price");
      item.name = String(item.name ?? "").replace(/[^a-zA-Z0-9 ]/g, "");

      await s(`item:${item.id}`, item);

      res.send(item);
    } catch (e) {
      bail(res, e.message);
    }
  },

  async del(req, res) {
    const {
      body: { item },
      user: { id },
    } = req;
    try {
      if (!item?.id) fail("item not found");
      const itemId = String(item.id);
      const inList = await db.lPos(`${id}:items`, itemId);
      if (inList === null || inList === undefined) fail("item not found");
      const existing = await g(`item:${itemId}`);
      if (ownedByOther(existing, id)) {
        // Not ours: drop it from our list but keep the real owner's item.
        await db.lRem(`${id}:items`, 0, itemId);
        fail("item not found");
      }

      await db.lRem(`${id}:items`, 0, itemId);
      await db.del(`item:${itemId}`);

      res.send({});
    } catch (e) {
      bail(res, e.message);
    }
  },

  async sort(req, res) {
    const {
      body: { items },
      user: { id },
    } = req;
    try {
      if (!Array.isArray(items)) fail("Invalid items");

      // Only items already in the caller's own list may be reordered. Before,
      // any id could be pushed here and then edited or deleted (audit H-1).
      const current = new Set(
        (await db.lRange(`${id}:items`, 0, -1)).map((v) => String(v)),
      );
      const ordered: string[] = [];
      const seen = new Set<string>();
      for (const entry of items) {
        const itemId =
          entry && typeof entry === "object" ? entry.id : entry;
        if (itemId === undefined || itemId === null) fail("item not found");
        const key = String(itemId);
        if (!current.has(key)) fail("item not found");
        const existing = await g(`item:${key}`);
        if (ownedByOther(existing, id)) fail("item not found");
        if (seen.has(key)) continue;
        seen.add(key);
        ordered.push(key);
        if (existing && !existing.ownerId) {
          existing.ownerId = id;
          await s(`item:${key}`, existing);
        }
      }

      await db.del(`${id}:items`);
      for (const itemId of ordered) {
        await db.rPush(`${id}:items`, itemId);
      }

      res.send({});
    } catch (e) {
      bail(res, e.message);
    }
  },
};
