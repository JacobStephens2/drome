//! `drome-server stats`: the daily totals and account retention as plain text,
//! for the person who runs the server. Reads only, and prints only sums.

use std::collections::BTreeMap;
use std::fmt::Write;

use rusqlite::{params, Connection, Result};

use crate::counts::{DAY1_BUCKETS, JOIN, LINK_OPEN};

/// The columns of the weekly table, in the order things happen to a person.
const FUNNEL: &[(&str, &str)] = &[
    (LINK_OPEN, "opened"),
    (JOIN, "joined"),
    ("start", "started"),
    ("first_log", "first log"),
    ("day7", "day 7"),
    ("day30", "day 30"),
    ("day75", "day 75"),
];

const MILESTONES: [i64; 3] = [7, 30, 75];

pub fn report(conn: &Connection, now_epoch: i64) -> Result<String> {
    let mut out = String::new();
    let has_counts: bool = conn.query_row(
        "SELECT COUNT(*) > 0 FROM sqlite_schema WHERE type = 'table' AND name = 'daily_count'",
        [],
        |r| r.get(0),
    )?;
    if has_counts {
        counts_report(conn, &mut out)?;
    } else {
        line(&mut out, "No counts yet: this database predates them.");
    }
    line(&mut out, "");
    accounts_report(conn, now_epoch, &mut out)?;
    refunds_report(conn, &mut out)?;
    Ok(out)
}

/// Group pass payments that bought nothing and have not been given back.
fn refunds_report(conn: &Connection, out: &mut String) -> Result<()> {
    let sold: bool = conn.query_row(
        "SELECT COUNT(*) > 0 FROM pragma_table_info('group_pass_payment')
         WHERE name = 'needs_refund'",
        [],
        |r| r.get(0),
    )?;
    if !sold {
        return Ok(());
    }
    let (payments, to_refund): (i64, i64) = conn.query_row(
        "SELECT COUNT(*), COUNT(*) FILTER (WHERE needs_refund AND refunded_at_epoch IS NULL)
         FROM group_pass_payment",
        [],
        |r| Ok((r.get(0)?, r.get(1)?)),
    )?;
    line(out, "");
    line(out, &format!("Group passes paid: {payments}"));
    line(out, &format!("Payments to refund in Stripe: {to_refund}"));
    if to_refund > 0 {
        line(
            out,
            "These paid for a group that already had its pass, or that no longer exists.",
        );
        line(out, "Look for \"REFUND NEEDED\" in the server log.");
    }
    Ok(())
}

fn line(out: &mut String, text: &str) {
    out.push_str(text);
    out.push('\n');
}

fn percent(part: i64, whole: i64) -> String {
    if whole == 0 {
        "-".to_owned()
    } else {
        format!("{:.0}%", part as f64 * 100.0 / whole as f64)
    }
}

fn counts_report(conn: &Connection, out: &mut String) -> Result<()> {
    let mut weeks: BTreeMap<String, BTreeMap<String, i64>> = BTreeMap::new();
    let mut totals: BTreeMap<String, i64> = BTreeMap::new();
    let mut stmt = conn.prepare(
        // The Monday of each day's week.
        "SELECT date(day, 'weekday 0', '-6 days'), event, SUM(n)
         FROM daily_count GROUP BY 1, 2",
    )?;
    let rows = stmt.query_map([], |r| {
        Ok((
            r.get::<_, String>(0)?,
            r.get::<_, String>(1)?,
            r.get::<_, i64>(2)?,
        ))
    })?;
    for row in rows {
        let (week, event, n) = row?;
        *totals.entry(event.clone()).or_default() += n;
        weeks.entry(week).or_default().insert(event, n);
    }
    let total = |event: &str| totals.get(event).copied().unwrap_or(0);

    line(out, "Totals by week (weeks start on Monday, UTC)");
    let mut header = format!("{:<12}", "week of");
    for (_, label) in FUNNEL {
        let _ = write!(header, "{label:>11}");
    }
    line(out, &header);
    for (week, events) in &weeks {
        let mut row = format!("{week:<12}");
        for (event, _) in FUNNEL {
            let _ = write!(row, "{:>11}", events.get(*event).copied().unwrap_or(0));
        }
        line(out, &row);
    }
    let mut row = format!("{:<12}", "all");
    for (event, _) in FUNNEL {
        let _ = write!(row, "{:>11}", total(event));
    }
    line(out, &row);

    line(out, "");
    line(out, "Funnel, all time (share of links opened)");
    for (event, label) in FUNNEL.iter().filter(|(event, _)| *event != "start") {
        line(
            out,
            &format!(
                "{label:<12}{:>8}{:>8}",
                total(event),
                percent(total(event), total(LINK_OPEN))
            ),
        );
    }
    line(
        out,
        "Counts are totals, not people: one person can open a link twice, and",
    );
    line(out, "someone who starts alone never opened one.");

    line(out, "");
    line(out, "Seconds from opening the link to Day 1");
    let day1_total: i64 = DAY1_BUCKETS.iter().map(|(_, name)| total(name)).sum();
    for (limit, name) in DAY1_BUCKETS {
        let label = if limit.is_finite() {
            format!("up to {limit}")
        } else {
            "longer".to_owned()
        };
        line(
            out,
            &format!(
                "{label:<12}{:>8}{:>8}",
                total(name),
                percent(total(name), day1_total)
            ),
        );
    }
    Ok(())
}

/// Accounts of one week, by how far they got.
#[derive(Default)]
struct Cohort {
    accounts: i64,
    /// Per milestone: accounts old enough to have got there, and those that did.
    reached: [(i64, i64); 3],
}

impl Cohort {
    fn add(&mut self, first_day: i64, last_day: i64, today: i64) {
        self.accounts += 1;
        for (slot, milestone) in self.reached.iter_mut().zip(MILESTONES) {
            // The day of the first log is day 1.
            if today - first_day + 1 >= milestone {
                slot.0 += 1;
                if last_day - first_day + 1 >= milestone {
                    slot.1 += 1;
                }
            }
        }
    }

    fn row(&self, label: &str) -> String {
        let mut row = format!("{label:<12}{:>11}", self.accounts);
        for (old_enough, reached) in self.reached {
            let cell = format!("{reached}/{old_enough} {}", percent(reached, old_enough));
            let _ = write!(row, "{cell:>14}");
        }
        row
    }
}

/// Retention from synced events. "Reached day N" means something was logged at
/// least N-1 days after the account's first log. The time of logging decides,
/// so filling in past days on the first evening earns nothing.
fn accounts_report(conn: &Connection, now_epoch: i64, out: &mut String) -> Result<()> {
    let today = now_epoch.div_euclid(86_400);
    let mut stmt = conn.prepare(
        "SELECT first_day, last_day, date(first_day * 86400, 'unixepoch', 'weekday 0', '-6 days')
         FROM (SELECT MIN((logged_at_epoch + tz_offset_secs) / 86400) AS first_day,
                      MAX((logged_at_epoch + tz_offset_secs) / 86400) AS last_day
               FROM event
               WHERE kind NOT IN ('goal_changed', 'cutoff_changed', 'revoked')
               GROUP BY account_id)",
    )?;
    let rows = stmt.query_map([], |r| {
        Ok((
            r.get::<_, i64>(0)?,
            r.get::<_, i64>(1)?,
            r.get::<_, String>(2)?,
        ))
    })?;
    let mut weeks: BTreeMap<String, Cohort> = BTreeMap::new();
    let mut all = Cohort::default();
    for row in rows {
        let (first_day, last_day, week) = row?;
        weeks
            .entry(week)
            .or_default()
            .add(first_day, last_day, today);
        all.add(first_day, last_day, today);
    }
    let accounts: i64 = conn.query_row("SELECT COUNT(*) FROM account", params![], |r| r.get(0))?;

    line(out, "Accounts, from synced logs (by week of the first log)");
    line(
        out,
        &format!(
            "{:<12}{:>11}{:>14}{:>14}{:>14}",
            "week of", "first log", "day 7", "day 30", "day 75"
        ),
    );
    for (week, cohort) in &weeks {
        line(out, &cohort.row(week));
    }
    line(out, &all.row("all"));
    line(
        out,
        &format!(
            "{accounts} accounts in all. Each day column shows those still logging by then, \
             out of those old enough."
        ),
    );
    Ok(())
}
