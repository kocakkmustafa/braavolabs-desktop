//! EK1-06: the proof that a request comes from this enrolled app (platform `media/caller-identity.md`).
//! Only [`crate::api_proxy`]'s gate asks for one, for the request it is about to send. The webview can
//! neither ask for a signature nor see one. OFF unless the build has the switch.

use std::sync::{Arc, Mutex};

use serde_json::Value;
use sha2::{Digest, Sha256};

use super::key::{self, Identity, Owner};
use super::{lock, random_uuid};
use crate::computer_dispatch::hex;
use crate::SecretBackend;

/// The switch of this build. A page cannot set it: without it no key is read for a request and
/// neither a request nor an enrollment changes.
const SWITCH: Option<&str> = option_env!("BRAAVO_EK106_CALLER");

/// The key of the last account that sent something, or that it has none.
type Known = Option<(Owner, Option<Arc<Identity>>)>;

pub struct Caller {
    on: bool,
    known: Mutex<Known>,
}

impl Default for Caller {
    fn default() -> Self {
        Self::switched(SWITCH == Some("1"))
    }
}

impl Caller {
    pub(crate) fn switched(on: bool) -> Self {
        Self { on, known: Default::default() }
    }

    pub fn on(&self) -> bool {
        self.on
    }

    /// The next request reads the key again: it changed, or the account did.
    pub fn clear(&self) {
        *lock(&self.known) = None;
    }

    /// The enrolled key of this account. The lock is held while it is read, so a [`Caller::clear`]
    /// after a change can never be overtaken by the old key. A store that does not answer is asked again.
    fn identity(&self, backend: &dyn SecretBackend, owner: &Owner) -> Option<Arc<Identity>> {
        let mut known = lock(&self.known);
        if let Some((of, me)) = &*known {
            if of == owner {
                return me.clone();
            }
        }
        let me = key::enrolled(backend, owner).ok()?.map(Arc::new);
        *known = Some((owner.clone(), me.clone()));
        me
    }

    /// The header value for one attempt, new each time. `path`: below the API address, as sent, with
    /// its query. `None`: send without it, and the server decides.
    pub fn header(&self, backend: &dyn SecretBackend, owner: &Owner, method: &str, path: &str, body: Option<&Value>, at: u64) -> Option<String> {
        if !self.on {
            return None;
        }
        let hash = body_hash(body)?;
        let me = self.identity(backend, owner)?;
        let request = random_uuid().ok()?;
        let signature = me.sign_caller(&operation(method, path), &request, at, &hash)?;
        Some(format!("1.executor.{}.{}.{request}.{at}.{signature}", me.computer_id, me.key_id))
    }
}

/// Whether the contract wants a proof for this request. `path` as the server's router reads it.
pub fn covers(method: &str, path: &str) -> bool {
    matches!(method, "POST" | "PUT" | "PATCH" | "DELETE") && !["/auth/", "/device-pairing/", "/executor/v1/"].iter().any(|p| path.starts_with(p))
}

fn operation(method: &str, path: &str) -> String {
    if (method, path) == ("POST", "/media/generate") {
        "media.generate".into()
    } else {
        format!("{method} {path}")
    }
}

/// SHA-256 of the canonical body; no body counts as `null`.
fn body_hash(body: Option<&Value>) -> Option<String> {
    let mut text = String::new();
    canonical(body.unwrap_or(&Value::Null), &mut text)?;
    Some(hex(&Sha256::digest(text.as_bytes())))
}

/// The JSON the server makes of the parsed body: keys by UTF-16 code units, strings and numbers as
/// ECMAScript's `JSON.stringify`.
fn canonical(v: &Value, out: &mut String) -> Option<()> {
    match v {
        Value::Number(n) => out.push_str(&number(n.as_f64()?)?),
        Value::Array(list) => {
            out.push('[');
            for (i, v) in list.iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                canonical(v, out)?;
            }
            out.push(']');
        }
        Value::Object(map) => {
            let mut names: Vec<_> = map.keys().collect();
            names.sort_by(|a, b| a.encode_utf16().cmp(b.encode_utf16()));
            out.push('{');
            for (i, name) in names.into_iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                out.push_str(&serde_json::to_string(name).ok()?);
                out.push(':');
                canonical(&map[name], out)?;
            }
            out.push('}');
        }
        // serde_json escapes strings exactly as JSON.stringify does.
        plain => out.push_str(&plain.to_string()),
    }
    Some(())
}

/// ECMAScript `Number::toString`. Rust gives the same shortest digits; only the layout differs.
fn number(x: f64) -> Option<String> {
    if !x.is_finite() {
        return None;
    }
    if x == 0.0 {
        return Some("0".into()); // also -0
    }
    let text = format!("{:e}", x.abs());
    let (mantissa, exponent) = text.split_once('e')?;
    let digits = mantissa.replace('.', "");
    let k = digits.len() as i32;
    let n = exponent.parse::<i32>().ok()? + 1; // where the point goes
    let zeros = |count: i32| "0".repeat(count as usize);
    let out = if k <= n && n <= 21 {
        format!("{digits}{}", zeros(n - k))
    } else if 0 < n && n <= 21 {
        format!("{}.{}", &digits[..n as usize], &digits[n as usize..])
    } else if -6 < n && n <= 0 {
        format!("0.{}{digits}", zeros(-n))
    } else {
        format!("{mantissa}e{}{}", if n > 0 { "+" } else { "" }, n - 1)
    };
    Some(if x < 0.0 { format!("-{out}") } else { out })
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Source, canonical text and its hash, computed with Node.
    #[test]
    fn a_body_is_written_and_hashed_as_ecmascript_does() {
        for (source, text, hash) in [
            ("null", "null", "74234e98afe7498fb5daf1f36ac2d78acc339464f950703b8c019892f982b90b"),
            ("{}", "{}", "44136fa355b3678a1146ad16f7e8649e94fb4fc21fe77e8310c060f61caaff8a"),
            (
                r#"{"b":[1,2,{"z":null,"a":true}],"a":"x","B":{}}"#,
                r#"{"B":{},"a":"x","b":[1,2,{"a":true,"z":null}]}"#,
                "0eb0e9115828af38ac71a8dfd42c1c7b533281080d386eb1c0b817928b14a975",
            ),
            (
                "[1.0,-0,-0.0,0.000001,0.0000001,1e-7,1e21,1e20,9007199254740993,18446744073709551615,-9223372036854775808,0.1,1.5e300,5e-324,1.7976931348623157e308,123.456,-1.25e-9,100,1e2,0.010,1234567890123456789012]",
                "[1,0,0,0.000001,1e-7,1e-7,1e+21,100000000000000000000,9007199254740992,18446744073709552000,-9223372036854776000,0.1,1.5e+300,5e-324,1.7976931348623157e+308,123.456,-1.25e-9,100,100,0.01,1.2345678901234568e+21]",
                "2e94561151ed39342f0bd8d84f5388f9fbf737f029b1e22f6ec2e5f739a0847e",
            ),
            (
                r#""\b\f\n\r\t\"\\\/\u0000\u001f\u007f é😀""#,
                "\"\\b\\f\\n\\r\\t\\\"\\\\/\\u0000\\u001f\u{7f}\u{2028}é😀\"",
                "5753a5ece66b549d2a42a48b1fe8c1e544e4e458cc0407975139c5d992d3316f",
            ),
            // UTF-16 order: the first half of the emoji comes before U+FFEE.
            (
                r#"{"😀":1,"￮":2,"é":3,"a":4,"10":5,"9":6}"#,
                "{\"10\":5,\"9\":6,\"a\":4,\"é\":3,\"😀\":1,\"\u{ffee}\":2}",
                "5709865f84e84eb1c5b9ec38b1c8350a039b5b1b607154db700cb6d51b32abe9",
            ),
        ] {
            let v: Value = serde_json::from_str(source).unwrap();
            let mut out = String::new();
            canonical(&v, &mut out).unwrap();
            assert_eq!(out, text);
            assert_eq!(body_hash(Some(&v)).unwrap(), hash);
            // What is sent is read back as the same body.
            let mut sent = String::new();
            canonical(&serde_json::from_str(&v.to_string()).unwrap(), &mut sent).unwrap();
            assert_eq!(sent, text);
        }
        assert_eq!(body_hash(None), body_hash(Some(&Value::Null)));
        assert!(number(f64::NAN).is_none() && number(f64::INFINITY).is_none());
    }

    #[test]
    fn only_what_the_contract_names_is_covered() {
        for method in ["POST", "PUT", "PATCH", "DELETE"] {
            assert!(covers(method, "/pipelines/a/run") && covers(method, "/media/generate"));
            for out in ["/auth/login", "/device-pairing/v1/sessions", "/executor/v1/claims"] {
                assert!(!covers(method, out));
            }
        }
        assert!(!covers("GET", "/runs") && !covers("HEAD", "/runs"));
        assert_eq!(operation("POST", "/media/generate"), "media.generate");
        assert_eq!(operation("PUT", "/media/generate"), "PUT /media/generate");
        assert_eq!(operation("POST", "/pipelines/abc/run?x=1"), "POST /pipelines/abc/run?x=1");
    }

    #[test]
    fn only_the_build_decides() {
        assert_eq!(Caller::default().on(), option_env!("BRAAVO_EK106_CALLER") == Some("1"));
        assert!(!Caller::switched(false).on());
    }
}
