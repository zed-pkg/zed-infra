//! Zed's explicitly public projection. No remote writes or registry bindings.
#![forbid(unsafe_code)]
use anyhow::{bail, ensure, Context, Result};
use futures_util::TryStreamExt;
use sqlx::{
    postgres::{PgConnectOptions, PgSslMode},
    sqlite::SqliteConnectOptions,
    Connection, PgConnection, Row, SqliteConnection,
};
use std::{env, fs::OpenOptions, path::Path};

const MIGRATION: &str = "0001_version_catalogue.sql";
const CHECKSUM: &str = "30ae9cc246ce5a0616cd39b63e5caad1c2ad7fd7d26383637d0ca9acadbacdd0";
type Version = (
    String,
    String,
    String,
    i64,
    String,
    Option<String>,
    Option<i64>,
);
const BATCH: usize = 100;
const MAX: i64 = 9_007_199_254_740_991;

fn public_key(s: &str) -> bool {
    (1..=214).contains(&s.len())
        && s.as_bytes()[0].is_ascii_alphanumeric()
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b".+_-".contains(&b))
}
fn validate((org, name, version, rev, state, digest, size): &Version) -> Result<()> {
    ensure!(
        [org, name, version].iter().all(|s| public_key(s)),
        "invalid coordinate"
    );
    ensure!((1..=MAX).contains(rev), "invalid revision");
    match (state.as_str(), digest, size) {
        ("removed", None, None) => Ok(()),
        ("listed" | "yanked", Some(hex), Some(n))
            if (0..=MAX).contains(n)
                && hex.len() == 64
                && hex
                    .bytes()
                    .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b)) =>
        {
            Ok(())
        }
        _ => bail!("invalid public payload"),
    }
}
async fn read(path: &str) -> Result<SqliteConnection> {
    let opts = SqliteConnectOptions::new()
        .filename(Path::new(path))
        .read_only(true);
    let mut db = SqliteConnection::connect_with(&opts).await?;
    sqlx::raw_sql("PRAGMA query_only=ON; PRAGMA trusted_schema=OFF; BEGIN")
        .execute(&mut db)
        .await?;
    Ok(db)
}

// Adapt only the separate public D1 binding. Its seven fields are exhaustive.
// Synthesize the expected migration ledger from the pinned catalogue, never
// from the observed target. No value is interpolated into SQL.
async fn snapshot(input: &str, out: &str) -> Result<()> {
    let mut db = read(input).await?;
    let mut opts = OpenOptions::new();
    opts.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }
    opts.open(out)?;
    let mut dest =
        SqliteConnection::connect_with(&SqliteConnectOptions::new().filename(out)).await?;
    let mut tx = dest.begin().await?;
    sqlx::raw_sql(
        "CREATE TABLE versions(org TEXT NOT NULL,name TEXT NOT NULL,version TEXT NOT NULL,
      revision INTEGER NOT NULL,state TEXT NOT NULL,digest TEXT,size_bytes INTEGER,
      PRIMARY KEY(org,name,version)) STRICT, WITHOUT ROWID;
      CREATE TABLE migrations(name TEXT PRIMARY KEY,sha256 TEXT NOT NULL) STRICT;",
    )
    .execute(&mut *tx)
    .await?;
    sqlx::query("INSERT INTO migrations VALUES(?,?)")
        .bind(MIGRATION)
        .bind(CHECKSUM)
        .execute(&mut *tx)
        .await?;
    let mut rows = sqlx::query_as::<_, Version>(
        "SELECT org,name,version,revision,state,digest,size_bytes
        FROM public_version ORDER BY org,name,version",
    )
    .fetch(&mut db);
    let mut count = 0u64;
    while let Some(row) = rows.try_next().await? {
        validate(&row)?;
        let (org, name, version, rev, state, digest, size) = row;
        sqlx::query("INSERT INTO versions VALUES(?,?,?,?,?,?,?)")
            .bind(org)
            .bind(name)
            .bind(version)
            .bind(rev)
            .bind(state)
            .bind(digest)
            .bind(size)
            .execute(&mut *tx)
            .await?;
        count += 1;
    }
    ensure!(count > 0, "empty public source");
    tx.commit().await?;
    dest.close().await?;
    println!("staged={count}");
    Ok(())
}

async fn batch(pg: &mut PgConnection, records: &[Version]) -> Result<u64> {
    let mut tx = pg.begin().await?;
    sqlx::raw_sql("SET LOCAL lock_timeout='3s'; SET LOCAL statement_timeout='15s'; SET LOCAL search_path=pg_catalog")
        .execute(&mut *tx).await?;
    let mut inserted = 0;
    for row in records {
        validate(row)?;
        let (org, name, version, rev, state, digest, size) = row;
        let n = sqlx::query(
            "INSERT INTO zpkg_shadow.versions(org,name,version,revision,state,digest,size_bytes)
            VALUES($1,$2,$3,$4,$5,$6,$7) ON CONFLICT (org,name,version) DO NOTHING",
        )
        .bind(org)
        .bind(name)
        .bind(version)
        .bind(rev)
        .bind(state)
        .bind(digest)
        .bind(size)
        .execute(&mut *tx)
        .await?
        .rows_affected();
        if n == 0 {
            let old = sqlx::query_as::<_, Version>(
                "SELECT org,name,version,revision,state,digest,size_bytes FROM zpkg_shadow.versions
              WHERE org=$1 AND name=$2 AND version=$3 FOR UPDATE",
            )
            .bind(org)
            .bind(name)
            .bind(version)
            .fetch_one(&mut *tx)
            .await?;
            ensure!(&old == row, "conflicting existing version");
        }
        inserted += n;
    }
    tx.commit().await?;
    Ok(inserted)
}

// Only a process-local disposable cluster. No DSN, password or hostname input.
// The test harness creates the marker in the same ephemeral database.
async fn backfill(input: &str, port: &str, database: &str, marker: &str) -> Result<()> {
    let suffix = database
        .strip_prefix("zed_shadow_test_")
        .context("scratch database required")?;
    ensure!(
        !suffix.is_empty() && suffix.bytes().all(|b| b.is_ascii_digit()) && !marker.is_empty(),
        "bad scratch identity"
    );
    let opts = PgConnectOptions::new_without_pgpass()
        .host("127.0.0.1")
        .hostaddr(std::net::Ipv4Addr::LOCALHOST)
        .port(port.parse()?)
        .database(database)
        .username("postgres")
        .ssl_mode(PgSslMode::Disable);
    let mut pg = PgConnection::connect_with(&opts).await?;
    let guard =
        sqlx::query("SELECT current_database()::text, marker FROM public.zed_local_rehearsal")
            .fetch_one(&mut pg)
            .await?;
    ensure!(
        guard.try_get::<String, _>(0)? == database && guard.try_get::<String, _>(1)? == marker,
        "scratch marker mismatch"
    );
    let ledger: Vec<(String, String)> =
        sqlx::query_as("SELECT name,sha256 FROM zpkg_shadow.migrations")
            .fetch_all(&mut pg)
            .await?;
    ensure!(
        ledger == [(MIGRATION.into(), CHECKSUM.into())],
        "unexpected migration ledger"
    );
    let mut db = read(input).await?;
    let mut rows = sqlx::query_as::<_, Version>(
        "SELECT org,name,version,revision,state,digest,size_bytes
        FROM versions ORDER BY org,name,version",
    )
    .fetch(&mut db);
    let mut pending = Vec::with_capacity(BATCH);
    let mut inserted = 0;
    let mut seen = 0u64;
    while let Some(row) = rows.try_next().await? {
        pending.push(row);
        seen += 1;
        if pending.len() == BATCH {
            inserted += batch(&mut pg, &pending).await?;
            pending.clear();
        }
    }
    if !pending.is_empty() {
        inserted += batch(&mut pg, &pending).await?;
    }
    ensure!(seen > 0, "empty backfill");
    pg.close().await?;
    println!("checked={seen} inserted={inserted}");
    Ok(())
}

#[tokio::main(flavor = "current_thread")]
async fn main() {
    let args: Vec<String> = env::args().skip(1).collect();
    let result = match args.as_slice() {
        [cmd, input, out] if cmd == "snapshot" => snapshot(input, out).await,
        [cmd, input, port, database, marker] if cmd == "backfill-local" => {
            backfill(input, port, database, marker).await
        }
        _ => Err(anyhow::anyhow!("invalid arguments")),
    };
    if let Err(e) = result {
        // Suppress driver errors, which can contain values from failed constraints.
        let reason = e
            .downcast_ref::<&'static str>()
            .copied()
            .unwrap_or("check source, ledger and local database");
        eprintln!("zed-shadow failed: {reason}");
        std::process::exit(1);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn listed() -> Version {
        (
            "org".into(),
            "net.http".into(),
            "1.0.0-rc+1".into(),
            1,
            "listed".into(),
            Some("a".repeat(64)),
            Some(MAX),
        )
    }
    #[test]
    fn public_wire_limits() {
        let mut row = listed();
        assert!(validate(&row).is_ok());
        row.3 = MAX + 1;
        assert!(validate(&row).is_err());
        row.3 = 0;
        assert!(validate(&row).is_err());
        row.3 = MAX;
        for size in [None, Some(-1), Some(MAX + 1)] {
            row.6 = size;
            assert!(validate(&row).is_err());
        }
        assert!(!public_key(""));
        assert!(!public_key("org/name"));
        assert!(!public_key(&"a".repeat(215)));
    }
    #[test]
    fn tombstones_require_absent_payloads() {
        let mut row = listed();
        row.4 = "removed".into();
        assert!(validate(&row).is_err());
        row.5 = None;
        assert!(validate(&row).is_err());
        row.6 = None;
        assert!(validate(&row).is_ok());
        row.4 = "yanked".into();
        assert!(validate(&row).is_err());
    }
    #[test]
    fn digest_and_state_are_strict() {
        let mut row = listed();
        for bad in ["a".repeat(63), "g".repeat(64), "A".repeat(64)] {
            row.5 = Some(bad);
            assert!(validate(&row).is_err());
        }
        row.5 = Some("0".repeat(64));
        row.4 = "private".into();
        assert!(validate(&row).is_err());
    }
}
