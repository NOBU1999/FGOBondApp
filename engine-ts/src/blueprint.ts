// P3b-2：布局准备（对齐 search.py 的 prepare_blueprint / _choose_support_position）
import { CLASS_GROUPS, POSITIONS, type BoxServant, type CalculationRequest } from "./models.ts";
import { SupportConfig } from "./models.ts";
import { type DataContext } from "./calculator.ts";
import { PlacedMember } from "./team.ts";
import {
  Blueprint,
  CraftSlot,
  PlayerSlot,
  boxMap,
  isOumaCraft,
  servantInClassGroup,
} from "./teamBuild.ts";

export function chooseSupportPosition(
  req: CalculationRequest,
  playerSlots: PlayerSlot[],
): string {
  if (req.support && req.support.position) return req.support.position;
  const occupied = new Set(playerSlots.map((s) => s.position));
  if (!occupied.has("back_right")) return "back_right";
  for (const pos of POSITIONS) if (!occupied.has(pos)) return pos;
  return POSITIONS[POSITIONS.length - 1];
}

/**
 * 助战位还在、但还没指定助战从者时的口径（回到 2026-12-13「6 个自家位」之前）：
 * 从已收录从者里自动选一位可用助战（图鉴号最小、符合职阶筛选、未在排除名单里）。
 * 只有「取消助战」后完全没有助战位（support.position === null）才走 6 个自家位。
 */
function chooseAutoSupportServantId(ctx: DataContext, req: CalculationRequest): number | null {
  let best: number | null = null;
  for (const sid of ctx.servants.keys()) {
    if (req.excluded_servant_ids.has(sid)) continue;
    if (!servantInClassGroup(ctx, sid, req.class_group)) continue;
    if (best === null || sid < best) best = sid;
  }
  return best;
}

export function prepareBlueprint(req: CalculationRequest, ctx: DataContext): Blueprint {
  if (req.class_group && !(req.class_group in CLASS_GROUPS)) {
    throw new Error(`未知职阶筛选: ${req.class_group}`);
  }
  const box: Map<number, BoxServant> = boxMap(req);
  const rawSlots = new Map<string, PlayerSlot>();
  for (const pos of POSITIONS) {
    rawSlots.set(
      pos,
      new PlayerSlot({ position: pos, is_crown: req.crown_positions.has(pos) }),
    );
  }

  const usedPositions = new Set<string>();
  const fixedServantIds = new Set<number>();
  const fixedPlayerMembers: PlacedMember[] = [];

  const fixedServants = [...req.fixed_servants];
  const unspecified = fixedServants.filter((fs) => !fs.position);
  const specified = fixedServants.filter((fs) => fs.position);

  const checkServantClass = (sid: number): void => {
    if (!servantInClassGroup(ctx, sid, req.class_group)) {
      const name = ctx.servants.get(sid)?.name ?? sid;
      throw new Error(`固定从者 ${name} 不属于当前职阶筛选，请先调整职阶或移除该从者`);
    }
  };

  for (const fs of specified) {
    if (fixedServantIds.has(fs.servant_id)) throw new Error(`固定从者重复: ${fs.servant_id}`);
    if (!POSITIONS.includes(fs.position as any)) throw new Error(`未知位置: ${fs.position}`);
    if (usedPositions.has(fs.position!)) throw new Error(`固定从者位置冲突: ${fs.position}`);
    checkServantClass(fs.servant_id);
    usedPositions.add(fs.position!);
    fixedServantIds.add(fs.servant_id);
    rawSlots.get(fs.position!)!.fixed_servant_id = fs.servant_id;
  }

  for (const pos of POSITIONS) {
    if (!usedPositions.has(pos) && unspecified.length > 0) {
      const fs = unspecified.shift()!;
      if (fixedServantIds.has(fs.servant_id)) throw new Error(`固定从者重复: ${fs.servant_id}`);
      checkServantClass(fs.servant_id);
      usedPositions.add(pos);
      fixedServantIds.add(fs.servant_id);
      rawSlots.get(pos)!.fixed_servant_id = fs.servant_id;
    }
  }
  if (unspecified.length > 0) throw new Error("固定从者位置不足");

  // 「名单成员自动算冠位」：**固定位**上的名单成员一律算冠位（静态，整趟不变）。
  // 自由位由程序挑人，那一部分在 search.ts 里逐队派生（blueprintWithCrowns）。
  const crownPositions = new Set<string>(req.crown_positions);
  if (req.crown_auto_servants) {
    for (const [pos, slot] of rawSlots) {
      if (slot.fixed_servant_id !== null && req.crown_servant_ids.has(Number(slot.fixed_servant_id))) {
        slot.is_crown = true;
        crownPositions.add(pos);
      }
    }
  }

  const usedCraftSlots = new Set<string>();
  const fixedBondIds: number[] = [];
  const fixedOtherIds: number[] = [];
  for (const fc of req.fixed_crafts) {
    const slotNo = fc.slot;
    if (!POSITIONS.includes(fc.position as any)) throw new Error(`未知礼装位置: ${fc.position}`);
    if (slotNo !== 0 && slotNo !== 1) throw new Error(`未知礼装槽位: ${slotNo}`);
    const slot = rawSlots.get(fc.position)!;
    if (slotNo === 1 && !slot.is_crown) {
      throw new Error(`位置 ${fc.position} 未设为冠位从者，不能有第二礼装`);
    }
    const craft = ctx.crafts.get(fc.craft_id);
    if (craft === undefined) throw new Error(`礼装不存在: ${fc.craft_id}`);
    if (fc.type === "bond" && isOumaCraft(ctx, fc.craft_id)) continue;
    const key = `${fc.position}#${slotNo}`;
    if (usedCraftSlots.has(key)) {
      throw new Error(`固定礼装位置冲突: ${fc.position} 槽位 ${slotNo}`);
    }
    usedCraftSlots.add(key);
    if (slotNo === 0) {
      slot.fixed_craft_id = fc.craft_id;
      slot.fixed_craft_type = fc.type;
    } else {
      slot.fixed_second_craft_id = fc.craft_id;
      slot.fixed_second_craft_type = fc.type;
    }
    if (fc.type === "bond") fixedBondIds.push(fc.craft_id);
    else fixedOtherIds.push(fc.craft_id);
  }

  const manualSupport = new SupportConfig({
    servant_id: req.support?.servant_id ?? null,
    craft_id: req.support?.craft_id ?? null,
    second_craft_id: req.support?.second_craft_id ?? null,
    position: req.support?.position ?? null,
  });
  if (manualSupport.craft_id !== null && isOumaCraft(ctx, manualSupport.craft_id)) {
    manualSupport.craft_id = null;
  }
  if (
    manualSupport.second_craft_id !== null &&
    isOumaCraft(ctx, manualSupport.second_craft_id)
  ) {
    manualSupport.second_craft_id = null;
  }
  if (
    manualSupport.servant_id !== null &&
    !servantInClassGroup(ctx, manualSupport.servant_id, req.class_group)
  ) {
    const info = ctx.servants.get(manualSupport.servant_id);
    throw new Error(
      `助战从者 ${info ? info.name : manualSupport.servant_id} 不属于当前职阶筛选，请先调整职阶`,
    );
  }

  // 2026-12-23：只要界面上还有一格标成「助战位」（support.position 有值），
  // 即使还没选助战从者，这一格也保留给助战，不能悄悄退化成 6 个自家位。
  // 只有右键「取消助战」后完全没有助战位（position 为 null）才走 6 个自家位。
  const hasSupportSlot = manualSupport.servant_id !== null || manualSupport.position !== null;
  const playerSlotsAll = [...rawSlots.values()];
  let supportPosition: string | null = null;
  if (hasSupportSlot) {
    supportPosition = chooseSupportPosition(req, playerSlotsAll);
    const supportSlot = rawSlots.get(supportPosition)!;
    if (supportSlot.fixed_servant_id !== null) {
      throw new Error(`助战位与固定从者冲突: ${supportPosition}`);
    }
    if (supportSlot.fixed_craft_id !== null || supportSlot.fixed_second_craft_id !== null) {
      throw new Error(`助战位与固定礼装冲突: ${supportPosition}`);
    }
  }

  const playerSlots = (supportPosition === null
    ? POSITIONS
    : POSITIONS.filter((pos) => pos !== supportPosition)
  ).map((pos) => rawSlots.get(pos)!);

  const fixedStageByPosition = new Map<string, string>();
  for (const fs of req.fixed_servants) {
    if (fs.position && fs.stage) fixedStageByPosition.set(fs.position, fs.stage);
  }

  for (const slot of playerSlots) {
    if (slot.fixed_servant_id === null) continue;
    const bs = box.get(slot.fixed_servant_id);
    if (!bs) throw new Error(`固定从者不在 Box 中: ${slot.fixed_servant_id}`);
    const userStage = fixedStageByPosition.get(slot.position) ?? null;
    fixedPlayerMembers.push(
      new PlacedMember({
        position: slot.position,
        servant_id: slot.fixed_servant_id,
        stage: userStage ?? bs.stage,
        personal_bonus: bs.personal_bonus,
        aura_bonus: bs.aura_bonus,
        max_bond: bs.max_bond,
        bond_switch1: bs.bond_switch1,
        bond_switch2: bs.bond_switch2,
        craft_id: slot.fixed_craft_id,
        second_craft_id: slot.fixed_second_craft_id,
        is_crown: slot.is_crown,
        fixed: true,
        stage_locked: userStage !== null,
      }),
    );
  }

  const freeServantPositions = playerSlots
    .filter((s) => s.fixed_servant_id === null)
    .map((s) => s.position);

  const orderedSlots = [...playerSlots].sort((a, b) => {
    const ca = a.is_crown ? 0 : 1;
    const cb = b.is_crown ? 0 : 1;
    if (ca !== cb) return ca - cb;
    return POSITIONS.indexOf(a.position as any) - POSITIONS.indexOf(b.position as any);
  });
  const playerCraftSlots: CraftSlot[] = [];
  for (const slot of orderedSlots) {
    playerCraftSlots.push(
      new CraftSlot({
        position: slot.position,
        index: 0,
        fixed_craft_id: slot.fixed_craft_id,
        fixed_craft_type: slot.fixed_craft_type,
      }),
    );
    if (slot.is_crown) {
      playerCraftSlots.push(
        new CraftSlot({
          position: slot.position,
          index: 1,
          fixed_craft_id: slot.fixed_second_craft_id,
          fixed_craft_type: slot.fixed_second_craft_type,
        }),
      );
    }
  }
  const freeBondPositions = playerCraftSlots
    .filter((cs) => cs.fixed_craft_id === null)
    .map((cs) => cs.position);

  // 助战位在、但没指定助战从者：按优化前的口径自动选一位可用助战。
  let supportServantId = manualSupport.servant_id;
  if (supportPosition !== null && supportServantId === null) {
    supportServantId = chooseAutoSupportServantId(ctx, req);
    if (supportServantId === null) {
      throw new Error("没有可用的助战从者：请选择助战从者、取消助战，或调整职阶筛选 / 排除名单");
    }
  }

  return new Blueprint({
    support_position: supportPosition,
    support_servant_id: supportServantId,
    // 没有助战从者 ⇒ 挂在助战位上的礼装也没有意义（不参与计算）
    support_craft_id: supportPosition === null ? null : manualSupport.craft_id,
    support_second_craft_id: supportPosition === null ? null : manualSupport.second_craft_id,
    player_slots: playerSlots,
    fixed_player_members: fixedPlayerMembers,
    free_servant_positions: freeServantPositions,
    player_craft_slots: playerCraftSlots,
    free_bond_positions: freeBondPositions,
    fixed_bond_craft_ids: fixedBondIds,
    fixed_other_craft_ids: fixedOtherIds,
    fixed_servant_ids: fixedServantIds,
    crown_positions: crownPositions,
    crown_servant_ids: req.crown_auto_servants ? new Set(req.crown_servant_ids) : new Set(),
  });
}
