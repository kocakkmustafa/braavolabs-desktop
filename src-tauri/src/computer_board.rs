//! BIL-10: which keys give a character on Linux. X11 has no "type this character" of its own, so every
//! character of an approved text needs a key of the layout that is active now. A character without one is
//! refused before the first key; the layout is never changed for it.
//!
//! Pure: the X server's answers come in as plain numbers (`computer_x11.rs`), so the rules run in every test.

pub const SHIFT: u8 = 1;
pub const CONTROL: u8 = 4;
pub const ALT: u8 = 8;

const SHIFT_KEYS: [u32; 2] = [0xffe1, 0xffe2];
const CONTROL_KEYS: [u32; 2] = [0xffe3, 0xffe4];
const ALT_KEYS: [u32; 2] = [0xffe9, 0xffea];
/// AltGr.
const THIRD_KEYS: [u32; 1] = [0xfe03];

/// How the modifiers of a key choose its level (an XKB key type).
#[derive(Clone, Debug, Default)]
pub struct Kind {
    /// The modifiers it looks at.
    pub mods: u8,
    /// In force, modifiers, level.
    pub map: Vec<(bool, u8, u8)>,
}

/// One key: its symbols, group after group, `width` levels each.
#[derive(Clone, Debug, Default)]
pub struct Row {
    pub code: u8,
    pub group_info: u8,
    pub width: u8,
    pub kinds: [u8; 4],
    pub syms: Vec<u32>,
}

#[derive(Clone, Debug, Default)]
pub struct Board {
    pub kinds: Vec<Kind>,
    pub rows: Vec<Row>,
    /// Key, the modifiers it sets.
    pub sets: Vec<(u8, u8)>,
    /// The active layout.
    pub group: u8,
    /// Modifiers that are switched on now, Num Lock for one.
    pub locked: u8,
}

/// What is sent: keys held, and the one pressed.
#[derive(Clone, Debug, PartialEq)]
pub struct Press {
    pub held: Vec<u8>,
    pub code: u8,
}

impl Row {
    /// The place of the active layout on this key. A key with fewer layouts uses one of its own.
    fn group(&self, active: u8) -> Option<u8> {
        let count = self.group_info & 0x0f;
        if count == 0 {
            return None;
        }
        if active < count {
            return Some(active);
        }
        Some(match self.group_info & 0xc0 {
            0x40 => count - 1,
            0x80 => Some(self.group_info >> 4 & 3).filter(|g| *g < count).unwrap_or(0),
            _ => active % count,
        })
    }
    fn sym(&self, group: u8, level: u8) -> Option<u32> {
        if level >= self.width {
            return None;
        }
        self.syms.get(usize::from(group) * usize::from(self.width) + usize::from(level)).copied().filter(|s| *s != 0)
    }
}

impl Board {
    fn level(&self, row: &Row, group: u8, held: u8) -> Option<u8> {
        let kind = self.kinds.get(usize::from(*row.kinds.get(usize::from(group))?))?;
        let held = held & kind.mods;
        Some(kind.map.iter().find(|(active, mods, _)| *active && *mods == held).map_or(0, |(_, _, level)| *level))
    }
    /// The symbol this key gives now while `held` is down.
    fn gives(&self, row: &Row, held: u8) -> Option<u32> {
        let group = row.group(self.group)?;
        row.sym(group, self.level(row, group, held | self.locked)?)
    }
    /// The key that is this modifier, and what it sets.
    fn modifier(&self, names: &[u32], sets: u8) -> Option<(u8, u8)> {
        let row = |code: u8| self.rows.iter().find(|r| r.code == code);
        self.sets.iter().copied().find(|(code, mods)| *mods != 0 && (sets == 0 || *mods == sets) && row(*code).and_then(|r| self.gives(r, 0)).is_some_and(|s| names.contains(&s)))
    }
    /// The key that gives a wanted symbol with nothing held but `with` (which must not change it).
    pub fn alone(&self, wanted: impl Fn(u32) -> bool, with: u8) -> Option<u8> {
        self.rows.iter().find(|r| [0, with & !SHIFT].into_iter().all(|held| self.gives(r, held).is_some_and(&wanted))).map(|r| r.code)
    }
    /// The keys that give a wanted symbol: alone, with shift, with AltGr, with both.
    pub fn text(&self, wanted: impl Fn(u32) -> bool) -> Option<Press> {
        let shift = self.modifier(&SHIFT_KEYS, SHIFT);
        let third = self.modifier(&THIRD_KEYS, 0);
        let ways = [Some(vec![]), shift.map(|s| vec![s]), third.map(|t| vec![t]), shift.zip(third).map(|(s, t)| vec![s, t])];
        ways.into_iter().flatten().find_map(|way| {
            let held = way.iter().fold(0, |all, (_, mods)| all | mods);
            let row = self.rows.iter().find(|r| self.gives(r, held).is_some_and(&wanted))?;
            Some(Press { held: way.iter().map(|(code, _)| *code).collect(), code: row.code })
        })
    }
    /// The keys of a combination: its modifiers, and the key that gives the symbol without shift.
    pub fn combination(&self, mods: u8, wanted: impl Fn(u32) -> bool) -> Option<Press> {
        let held = [(CONTROL, &CONTROL_KEYS), (ALT, &ALT_KEYS), (SHIFT, &SHIFT_KEYS)]
            .into_iter()
            .filter(|(bit, _)| mods & bit != 0)
            .map(|(bit, names)| self.modifier(names, bit).map(|(code, _)| code))
            .collect::<Option<Vec<_>>>()?;
        Some(Press { held, code: self.alone(wanted, mods)? })
    }
}

/// The keys `find` names, when every one of the keyboards gives the same ones. A test key can switch the
/// server from the layout of one keyboard to that of another, and each of these must then mean the same.
pub fn agreed(boards: &[Board], find: impl Fn(&Board) -> Option<Press>) -> Option<Press> {
    let mut found = boards.iter().map(find);
    let first = found.next()??;
    found.all(|other| other.as_ref() == Some(&first)).then_some(first)
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;

    const L3: u8 = 0x80;

    /// Two layouts, American and Turkish, as an X server describes them. Num Lock is on.
    fn board(group: u8) -> Board {
        let one = Kind { mods: 0, map: vec![] };
        let letter = Kind { mods: SHIFT | 2, map: vec![(true, SHIFT, 1), (true, 2, 1)] };
        let four = Kind { mods: SHIFT | L3, map: vec![(true, SHIFT, 1), (true, L3, 2), (true, SHIFT | L3, 3)] };
        let pad = Kind { mods: SHIFT | 0x10, map: vec![(true, 0x10, 1)] };
        let row = |code, group_info, width, kinds, syms: &[u32]| Row { code, group_info, width, kinds, syms: syms.to_vec() };
        Board {
            kinds: vec![one, letter, four, pad],
            rows: vec![
                row(38, 2, 2, [1, 1, 0, 0], &[0x61, 0x41, 0x61, 0x41]),                         // a A
                row(47, 2, 4, [1, 2, 0, 0], &[0x3b, 0x3a, 0, 0, 0x1ba, 0x1aa, 0xfe52, 0]),      // ; : | ş Ş (accent that waits)
                row(24, 2, 4, [1, 2, 0, 0], &[0x71, 0x51, 0, 0, 0x71, 0x51, 0x40, 0]),          // q Q | q Q @
                row(36, 1, 1, [0, 0, 0, 0], &[0xff0d]),                                         // Return, one layout
                row(87, 1, 2, [3, 0, 0, 0], &[0xff9c, 0xffb1]),                                 // number pad: End, 1
                row(50, 1, 1, [0, 0, 0, 0], &[0xffe1]),
                row(37, 1, 1, [0, 0, 0, 0], &[0xffe3]),
                row(64, 1, 1, [0, 0, 0, 0], &[0xffe9]),
                row(108, 1, 1, [0, 0, 0, 0], &[0xfe03]),
            ],
            sets: vec![(50, SHIFT), (37, CONTROL), (64, ALT), (108, L3)],
            group,
            locked: 0x10,
        }
    }
    fn press(held: &[u8], code: u8) -> Option<Press> {
        Some(Press { held: held.to_vec(), code })
    }

    #[test]
    fn a_character_comes_from_the_active_layout_or_not_at_all() {
        let (us, tr) = (board(0), board(1));
        assert_eq!(us.text(|s| s == 0x61), press(&[], 38));
        assert_eq!(us.text(|s| s == 0x41), press(&[50], 38));
        assert_eq!(us.text(|s| s == 0x3b), press(&[], 47));
        assert_eq!(us.text(|s| s == 0x1ba), None, "no ş on the American layout");
        assert_eq!(tr.text(|s| s == 0x1ba), press(&[], 47));
        assert_eq!(tr.text(|s| s == 0x40), press(&[108], 24), "AltGr");
        assert_eq!(tr.text(|s| s == 0x3b), None);
        assert_eq!(tr.text(|s| s == 0xff0d), press(&[], 36), "a key with one layout serves both");
        assert_eq!(us.text(|s| s == 0xffb1), press(&[], 87), "Num Lock is on");
        assert_eq!(Board { locked: 0, ..us }.text(|s| s == 0xffb1), None);
    }

    #[test]
    fn two_keyboards_must_give_the_same_keys() {
        let both = [board(0), board(1)];
        let a = |b: &Board| b.text(|s| s == 0x61);
        assert_eq!(agreed(&both, a), press(&[], 38), "the same key on both");
        assert_eq!(agreed(&both, |b| b.text(|s| s == 0x3b)), None, "only on the first");
        assert_eq!(agreed(&both, |b| b.text(|s| s == 0x1ba)), None, "only on the second");
        let mut moved = board(0);
        moved.rows[0].code = 39;
        assert_eq!(agreed(&[board(0), moved], a), None, "another key");
        assert_eq!(agreed(&[], a), None, "no keyboard was read");
    }

    #[test]
    fn a_combination_uses_the_key_that_gives_the_letter_alone() {
        let (us, tr) = (board(0), board(1));
        assert_eq!(us.combination(CONTROL, |s| s == 0x61), press(&[37], 38));
        assert_eq!(us.combination(CONTROL | SHIFT, |s| s == 0x61), press(&[37, 50], 38));
        assert_eq!(us.combination(ALT, |s| s == 0xff0d), press(&[64], 36));
        assert_eq!(us.combination(CONTROL, |s| s == 0x3a), None, "only with shift");
        assert_eq!(tr.combination(CONTROL, |s| s == 0x40), None, "only with AltGr");
        let mut bare = board(0);
        bare.sets.retain(|(code, _)| *code != 37);
        assert_eq!(bare.combination(CONTROL, |s| s == 0x61), None, "no control key");
    }

    #[test]
    fn a_key_with_fewer_layouts_keeps_to_its_own() {
        let row = |group_info| Row { group_info, ..Row::default() };
        assert_eq!(row(0).group(0), None);
        assert_eq!(row(2).group(3), Some(1), "wraps");
        assert_eq!(row(0x42).group(3), Some(1), "the last one");
        assert_eq!(row(0x92).group(3), Some(1), "the named one");
        assert_eq!(row(0xb2).group(3), Some(0), "a named one that is not there");
    }
}
