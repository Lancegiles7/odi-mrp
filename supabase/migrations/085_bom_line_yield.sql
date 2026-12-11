-- 085 — Per-BOM-line production yield
--
-- Yield (manufacturing loss allowance) has lived on the ingredient
-- (ingredients.yield_pct) and was invisible in the UI. Move it to the BOM line
-- so the same ingredient can carry a different yield in different products, and
-- it can be seen/edited per line in the BOM editor.
--
-- Semantics unchanged: the line's effective qty (cost AND ingredient demand) is
-- lifted by x (1 + yield). The engines read the line value first, falling back
-- to the ingredient's own yield_pct when the line is null, so nothing changes
-- until a line is edited.

ALTER TABLE public.bom_items
  ADD COLUMN IF NOT EXISTS yield_pct numeric;

COMMENT ON COLUMN public.bom_items.yield_pct IS
  'Production yield allowance for this BOM line (fraction, e.g. 0.14 = 14%) — lifts the line''s cost and ingredient demand by x (1 + yield). NULL = fall back to ingredients.yield_pct.';

-- Backfill: carry the existing ingredient-level yield onto its lines so the
-- current effective value is explicit and visible per line (e.g. the noodle
-- block's 5%). Lines whose ingredient has no yield stay NULL.
UPDATE public.bom_items bi
   SET yield_pct = i.yield_pct
  FROM public.ingredients i
 WHERE bi.ingredient_id = i.id
   AND COALESCE(i.yield_pct, 0) <> 0
   AND bi.yield_pct IS NULL;
