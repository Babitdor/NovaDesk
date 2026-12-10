//! When a routine runs next. Wall-clock times are the user's local time.
//!
//! ponytail: three shapes (once, daily/weekdays at HH:MM, every N minutes)
//! instead of cron; add cron expressions when a routine needs, say, "first
//! Monday of the month".

use chrono::{DateTime, Datelike, Duration, Local, NaiveTime, TimeZone, Weekday};

use super::store::RoutineSpec;
use crate::error::AppError;

pub fn parse_time(text: &str) -> Result<NaiveTime, AppError> {
    NaiveTime::parse_from_str(text.trim(), "%H:%M")
        .map_err(|_| AppError::Tools(format!("time must be 24h HH:MM, got {text:?}")))
}

/// Parses a local date-time such as `2026-12-10 08:30` or `2026-12-10T08:30`.
pub fn parse_local(text: &str) -> Result<i64, AppError> {
    let text = text.trim().replacen('T', " ", 1);
    let naive = chrono::NaiveDateTime::parse_from_str(&text, "%Y-%m-%d %H:%M").map_err(|_| {
        AppError::Tools(format!("at must be a local YYYY-MM-DD HH:MM, got {text:?}"))
    })?;
    Local
        .from_local_datetime(&naive)
        .earliest()
        .map(|at| at.timestamp_millis())
        .ok_or_else(|| AppError::Tools("that local time does not exist (clock change)".into()))
}

/// The first run strictly after `after` (epoch ms), or None for a spent `Once`.
pub fn next_after(spec: &RoutineSpec, after: i64) -> Option<i64> {
    match spec {
        RoutineSpec::Once => None,
        RoutineSpec::Every { minutes } => Some(after + i64::from((*minutes).max(1)) * 60_000),
        RoutineSpec::Daily { time, weekdays } => {
            let time = parse_time(time).ok()?;
            let from = Local.timestamp_millis_opt(after).single()?;
            (0..9).find_map(|offset| {
                let day = from.date_naive() + Duration::days(offset);
                if *weekdays && matches!(day.weekday(), Weekday::Sat | Weekday::Sun) {
                    return None;
                }
                let at: DateTime<Local> =
                    Local.from_local_datetime(&day.and_time(time)).earliest()?;
                (at.timestamp_millis() > after).then(|| at.timestamp_millis())
            })
        }
    }
}

pub fn describe(spec: &RoutineSpec, next_at: i64) -> String {
    match spec {
        RoutineSpec::Once => Local
            .timestamp_millis_opt(next_at)
            .single()
            .map_or("once".into(), |at| {
                format!("once at {}", at.format("%Y-%m-%d %H:%M"))
            }),
        RoutineSpec::Daily {
            time,
            weekdays: true,
        } => format!("weekdays at {time}"),
        RoutineSpec::Daily { time, .. } => format!("every day at {time}"),
        RoutineSpec::Every { minutes } => format!("every {minutes} min"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn local(text: &str) -> i64 {
        parse_local(text).unwrap()
    }

    #[test]
    fn daily_runs_later_today_or_tomorrow() {
        let spec = RoutineSpec::Daily {
            time: "08:30".into(),
            weekdays: false,
        };
        assert_eq!(
            next_after(&spec, local("2026-12-09 07:00")),
            Some(local("2026-12-09 08:30"))
        );
        assert_eq!(
            next_after(&spec, local("2026-12-09 08:30")),
            Some(local("2026-12-10 08:30"))
        );
    }

    #[test]
    fn weekdays_skip_the_weekend() {
        // 2026-12-11 is a Friday.
        let spec = RoutineSpec::Daily {
            time: "09:00".into(),
            weekdays: true,
        };
        assert_eq!(
            next_after(&spec, local("2026-12-11 10:00")),
            Some(local("2026-12-14 09:00"))
        );
    }

    #[test]
    fn every_and_once() {
        assert_eq!(
            next_after(&RoutineSpec::Every { minutes: 15 }, 0),
            Some(900_000)
        );
        assert_eq!(next_after(&RoutineSpec::Once, 0), None);
        assert!(parse_time("25:00").is_err());
        assert!(parse_local("tomorrow").is_err());
    }
}
