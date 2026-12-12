use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use super::{FIELDS, SAFE_INTEGER, component_cost, count};

/// 2048 限制原始明细，不限制可靠的累计金额。保留每笔原始上下文长度，
/// 不把多次短请求合成一笔长请求；价格表更新时仍可按新阶梯重算。
#[derive(Clone, Default, Serialize, Deserialize)]
pub(crate) struct SessionBill {
    groups: Vec<Group>,
    invalid: bool,
}

#[derive(Clone, Serialize, Deserialize)]
struct Group {
    model: String,
    tier: Option<String>,
    speed: Option<String>,
    geo: Option<String>,
    // 分项数量、已拆分的推理输出、未拆分的输出；不保留对话、响应正文或请求 ID。
    contexts: BTreeMap<u64, [u64; 8]>,
}

fn plus(a: u64, b: u64) -> Option<u64> {
    a.checked_add(b).filter(|n| *n <= SAFE_INTEGER)
}

impl SessionBill {
    fn bucket(
        &mut self,
        model: &str,
        tier: Option<&str>,
        speed: Option<&str>,
        geo: Option<&str>,
        context: u64,
    ) -> &mut [u64; 8] {
        let i = self
            .groups
            .iter()
            .position(|g| {
                g.model == model
                    && g.tier.as_deref() == tier
                    && g.speed.as_deref() == speed
                    && g.geo.as_deref() == geo
            })
            .unwrap_or_else(|| {
                self.groups.push(Group {
                    model: model.into(),
                    tier: tier.map(str::to_owned),
                    speed: speed.map(str::to_owned),
                    geo: geo.map(str::to_owned),
                    contexts: BTreeMap::new(),
                });
                self.groups.len() - 1
            });
        self.groups[i].contexts.entry(context).or_default()
    }

    pub(crate) fn add(&mut self, part: &Value) {
        if self.invalid {
            return;
        }
        let ok = (|| {
            let mut amounts = [0; 8];
            for (i, (field, _)) in FIELDS.iter().enumerate() {
                amounts[i] = count(&part[*field])?;
            }
            if let Some(n) = count(&part["reasoningTokens"]).filter(|n| *n <= amounts[1]) {
                amounts[6] = n;
            } else {
                // 无可靠拆分不等于缺少总输出；仅当定价区分推理时才不能计算。
                amounts[7] = amounts[1];
            }
            let text = |key: &str| match &part[key] {
                Value::Null => Some(None),
                Value::String(s) => Some(Some(s.as_str())),
                _ => None,
            };
            let context = if part["contextTokens"].is_null() {
                u64::MAX
            } else {
                count(&part["contextTokens"])?
            };
            let bin = self.bucket(
                part["model"].as_str()?,
                text("serviceTier")?,
                text("speed")?,
                text("inferenceGeo")?,
                context,
            );
            for (dst, n) in bin.iter_mut().zip(amounts) {
                *dst = plus(*dst, n)?;
            }
            Some(())
        })();
        self.invalid |= ok.is_none();
    }

    pub(crate) fn add_parts(&mut self, parts: &Value) {
        if let Some(parts) = parts.as_array() {
            for part in parts {
                self.add(part);
            }
        } else {
            self.invalid = true;
        }
    }

    pub(crate) fn merge(&mut self, other: &Self) {
        self.invalid |= other.invalid;
        if self.invalid {
            return;
        }
        for g in &other.groups {
            for (&context, counts) in &g.contexts {
                let dst = self.bucket(
                    &g.model,
                    g.tier.as_deref(),
                    g.speed.as_deref(),
                    g.geo.as_deref(),
                    context,
                );
                for (v, n) in dst.iter_mut().zip(counts) {
                    let Some(sum) = plus(*v, *n) else {
                        self.invalid = true;
                        return;
                    };
                    *v = sum;
                }
            }
        }
    }

    pub(crate) fn tokens(&self) -> Option<u64> {
        if self.invalid {
            return None;
        }
        self.groups
            .iter()
            .flat_map(|g| g.contexts.values())
            .try_fold(0, |sum, a| {
                a[..FIELDS.len()].iter().copied().try_fold(sum, plus)
            })
    }

    pub(super) fn quote(&self, prices: &Value, expected: u64, agy: bool) -> Option<f64> {
        if self.tokens() != Some(expected) {
            return None;
        }
        let mut usd = 0.0;
        for g in &self.groups {
            for (&context, a) in &g.contexts {
                let mut part = json!({"model":g.model,"serviceTier":g.tier,"speed":g.speed,"inferenceGeo":g.geo,
                    "contextTokens":(context != u64::MAX).then_some(context), "reasoningTokens":(a[7] == 0).then_some(a[6])});
                for (i, (field, kind)) in FIELDS.iter().enumerate() {
                    part[*field] = json!(a[i]);
                    usd += component_cost(prices, &part, field, kind, agy)?;
                }
            }
        }
        usd.is_finite().then_some(usd)
    }

    pub(crate) fn attach(&self, metrics: &mut Value, complete: bool) {
        let Some(obj) = metrics.as_object_mut() else {
            return;
        };
        obj.remove(elves_protocol_types::internal_keys::KEY_SESSION_BILLING_PARTS);
        obj.remove(elves_protocol_types::internal_keys::KEY_SESSION_FEE_BOOK);
        obj.insert(
            elves_protocol_types::internal_keys::KEY_SESSION_BILLING_COMPLETE.into(),
            json!(complete && !self.invalid),
        );
        if complete && !self.invalid {
            obj.insert(
                elves_protocol_types::internal_keys::KEY_SESSION_FEE_BOOK.into(),
                json!(self),
            );
        }
    }
}
