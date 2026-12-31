//! Seasons the server knows about (docs/WEB.md "Seasons"). The daily texts
//! live in the web app; the server only needs each season's dates and whether
//! people may start one yet.

pub struct Season {
    pub id: &'static str,
    pub name: &'static str,
    pub start_date: &'static str,
    pub length_days: u32,
}

pub const SEASONS: &[Season] = &[Season {
    id: "lent-2027",
    name: "Lent 2027",
    // Ash Wednesday.
    start_date: "2027-02-10",
    length_days: 75,
}];

pub fn find(id: &str) -> Option<&'static Season> {
    SEASONS.iter().find(|s| s.id == id)
}

/// Parses `DROME_SEASONS` (comma-separated ids). Returns the seasons to open
/// and the ids nobody has heard of, so startup can warn about a typo.
pub fn parse_open(value: &str) -> (Vec<&'static str>, Vec<String>) {
    let mut open = Vec::new();
    let mut unknown = Vec::new();
    for id in value.split(',').map(str::trim).filter(|id| !id.is_empty()) {
        match find(id) {
            Some(season) => open.push(season.id),
            None => unknown.push(id.to_owned()),
        }
    }
    (open, unknown)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn season_start_dates_are_real_dates() {
        for season in SEASONS {
            drome_core::time::parse_date(season.start_date).expect(season.id);
            assert!(season.length_days > 0);
        }
    }

    #[test]
    fn open_seasons_come_from_the_known_list() {
        assert_eq!(parse_open(""), (vec![], vec![]));
        assert_eq!(
            parse_open(" lent-2027 , nope"),
            (vec!["lent-2027"], vec!["nope".to_owned()])
        );
    }
}
