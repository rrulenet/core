# Engine reference

[Package overview](../README.md) · [Release history](https://github.com/rrulenet/core/releases)

## Table of contents

- [Temporal sources](#temporal-sources)
- [Selector validation](#selector-validation)
- [Search completeness](#search-completeness)

## Temporal sources

`RuleSource` advances nominal calendar values for every supported RFC frequency,
including HOURLY, MINUTELY, and SECONDLY. Ambiguous local times use the first
passage. Nonexistent times use the pre-transition offset, following RFC 5545's
verified erratum 4271; subsequent periods keep the nominal clock time. Resolved
collisions are sorted and deduplicated before COUNT. UNTIL is inclusive and
cannot be combined with COUNT. Invalid base-calendar dates are omitted;
RSCALE/SKIP keeps its extension policies.

`ElapsedSource`, exported from `@rrulenet/core/engine`, instead calculates
`start + n * every` on the instant timeline. Its spec requires an exact `start`
and an ISO time duration (`PT30M`, for example), with optional `tzid`, `count`,
or `until`. Steps must be positive whole seconds; exact anchors retain their
precision. The timezone only controls presentation. Most applications should
use `Recurrence.elapsed` from the public recurrence package.

RFC export rejects precision or a local DTSTART boundary it cannot preserve.
UNTIL is serialized in UTC. Unbounded source `all()` retains the existing finite
preview convention (513 values); use bounded or directional queries for other
parts of an unbounded series.

`RuleSource.iterate()`, `ElapsedSource.iterate()`, and `SetEngine.iterate()`
provide ordered streams for callers that stop early. RRULE COUNT applies before
explicit dates and exclusions. Dedicated RSCALE month/year sources and custom
sources without `iterate()` retain materialized traversal.

## Selector validation

Rule options and RFC parsing reject invalid `BYHOUR`, `BYMINUTE`, `BYSECOND`,
`BYMONTH`, and `BYMONTHDAY` values with a `RangeError` identifying the field
and offending value. Mixed valid/invalid lists are rejected as a whole.
The `bynmonthday` compatibility alias is validated too. Valid negative month
days and supported RSCALE leap-month tokens are accepted.

`BYSECOND=60` uses RFC 5545's fallback to second 59. Resulting collisions are
deduplicated before BYSETPOS and COUNT, while serialization retains the original
selector. Valid selectors that generate nonexistent calendar dates, such as day
31 in February, keep their existing omission or explicit RSCALE/SKIP behavior.

Repeated `BYHOUR`, `BYMINUTE`, and `BYSECOND` members represent one candidate
value during expansion. They do not shift BYSETPOS positions or consume COUNT;
the original lists remain available for serialization.

Positional selection uses the distinct chronological candidates of the whole
frequency interval. For example, a yearly rule spanning several months applies
BYSETPOS after expanding every selected month. Overlapping positive/negative
selectors and repeated days or weeks do not occupy additional positions.

Numeric RFC tokens must be decimal integers. Empty list members, hexadecimal
values, exponent notation, fractional tokens, and unsafe integers are rejected
before conversion, rather than silently changing a selector.

## Search completeness

Calendar-clock queries detect unreachable subdaily clock phases and can prove
that no eligible year can satisfy a Gregorian YEARLY rule. The yearly check
follows INTERVAL and considers the number of candidates available to BYSETPOS.
A proven impossible rule produces an empty result.
If the calendar search exhausts its candidate budget without establishing
completeness, it throws `RecurrenceSearchLimitError` (exported from the package
root and `/engine`), with code `RECURRENCE_SEARCH_LIMIT`. Do not interpret that
error as proof that a schedule has no further occurrences. Dedicated RSCALE
month/year expansion retains its separately bounded search implementation.

The engine can seek directly to an occurrence without spending the query
budget on earlier matches. Unfiltered ISO rules in UTC at weekly, daily,
hourly, minutely and secondly frequencies use fixed elapsed intervals
anchored at `DTSTART`. This applies to open rules and rules limited by
`COUNT` or `UNTIL`. A weekly rule inherits the weekday and clock of
`DTSTART` even if `WKST` names a different day.

An inclusive `UNTIL` caps the grid without adding an occurrence. For a
seven-minute rule starting at 09:00 UTC, an end at 09:15 leaves 09:14
as the last occurrence. The 513-result preview of an open rule never
limits a later query or stream. Near the upper Temporal limit, open and
`UNTIL` queries keep calendar traversal when advancing the cursor could
exceed the representable range.

In UTC and named zones, filtered ISO `DAILY` and `WEEKLY` rules can seek
directly when open or limited by `UNTIL`. Supported selectors include
plain `BYDAY`, `BYHOUR`, `BYMINUTE`, `BYSECOND`, `BYMONTH`, signed
`BYMONTHDAY` and `BYSETPOS`. The engine preserves `INTERVAL` and the
weekday phase of `DTSTART`. Positions apply to each active day for
`DAILY` and to each active week starting on `WKST` for `WEEKLY`.

Open and `UNTIL`-limited ISO `HOURLY` rules in UTC and named zones
support direct queries with or without these selectors. The engine
advances by `INTERVAL` local hours from `DTSTART`. `BYHOUR` and `BYDAY`
filter those hours. `BYMINUTE` and `BYSECOND` expand each matching hour,
then `BYSETPOS` selects positions within that hour before time zone
resolution and clipping to `DTSTART` and the inclusive `UNTIL`. Month
filters apply at local midnight even when the interval shifts the hour
from one day to the next.

For example, a two-hour rule starting at 00:15 in Chicago on the spring
transition date shifts the missing 02:15 to 03:15, then returns 04:15.
When the clock moves back, an ambiguous hour contributes only its earlier
passage. Queries during the second passage can still find the preceding
and following occurrences by instant.

ISO `MINUTELY` rules in UTC and named zones can also seek directly when
open or limited by `UNTIL`. In named zones, `INTERVAL` advances in local
minutes from `DTSTART`, even across an offset change. Plain `BYDAY`,
`BYHOUR` and `BYMINUTE` filter the reachable minutes.
Only `BYSECOND` expands each minute. `BYSETPOS` selects from its distinct
seconds before time zone resolution and clipping to the rule bounds.
For example, a seven-minute interval starting at 23:54:15 with
`BYMINUTE=54,1,15;BYSECOND=5,45` yields 23:54:45, 00:01:05, 00:01:45
and 00:15:05. The minute filter skips 00:08 without restarting the interval.

On the spring transition date in Chicago, a seven-minute rule starting
at 01:58 returns 03:01, 03:05 and 03:08 next. The missing 02:05 shifts
to 03:05, so it follows the regular 03:01 occurrence in instant order.

ISO `SECONDLY` rules in UTC and named zones also support direct queries
when open or limited by `UNTIL`. Plain `BYDAY`, `BYHOUR`, `BYMINUTE` and
`BYSECOND` filter the local seconds reachable from `DTSTART`. Each matching
period has one slot, so `BYSETPOS=1,-1` selects it once. A seven-second interval
starting at 23:59:54 with `BYSECOND=1,15` reaches 00:00:01 and 00:00:15.
The fractional second of `DTSTART` is preserved across date boundaries.
In named zones, the interval follows the local clock. For example, on
the spring transition date in Chicago, a seven-second rule starting at
01:59:58 reaches 03:00:03 before the shifted 02:00:05 at 03:00:05.

Without month filters the UTC grid stays anchored at `DTSTART`, even
when queries change direction or jump across years. With `BYMONTH` or
`BYMONTHDAY`, the engine indexes dates near the query and looks back for
a predecessor when needed. For example, with `BYMONTH=2;BYMONTHDAY=29`,
the matches on either side of 2100 are in 2096 and 2104.
If a full repeat of the interval and calendar filters would exceed the
Temporal range, the engine keeps calendar traversal.

In named zones, the engine resolves skipped and repeated wall times
before comparing instants with the query bounds and `UNTIL`. For example,
a daily rule selecting 02:30 and 03:30 in Chicago returns just one 03:30
on the spring transition date. Directional queries and window iterators
charge one candidate per returned instant. Full enumeration and the open
preview of filtered rules retain calendar traversal.

Eligible ISO rules with a positive `COUNT` also support direct access
at all seven frequencies in UTC or a named time zone.
Filtered UTC rules from weekly through secondly rank matching slots
directly without consulting time zone transitions. For example, an hourly
rule starting at 09:15 UTC with `BYMINUTE=0,30` counts 09:30 first,
then 10:00 and 10:30.

Hourly rules advance by `INTERVAL` local hours from
`DTSTART`. Plain `BYDAY` and `BYHOUR` filter the reachable hours.
`BYMINUTE` and `BYSECOND` expand each hour, then `BYSETPOS` selects
from its distinct clock times before time zone resolution and clipping
at `DTSTART`. For example, if 02:30 shifts to 03:30 and the rule also
selects 03:30, the pair consumes one occurrence of `COUNT`.

Minutely rules advance by `INTERVAL` local minutes. `BYMINUTE` filters
the reachable minutes alongside `BYHOUR` and plain `BYDAY`. Only
`BYSECOND` expands each minute, and `BYSETPOS` ranks its distinct seconds.
For example, a seven-minute interval starting at 09:54 reaches 10:01
and 10:08. A `BYMINUTE=0,1` filter keeps 10:01 and does not add 10:00.

Secondly rules advance by `INTERVAL` local seconds and preserve the
fractional second of `DTSTART`. All three clock selectors filter the
reachable seconds. For example, a seven-second interval starting at
09:59:54 reaches 10:00:01 and 10:00:08. With `BYSECOND=0,1`, only
10:00:01 qualifies among those times. Each qualifying period has one
slot, so `BYSETPOS=1,-1` selects it once. Ordinal weekdays in subdaily
rules use the general search.

Daily rules apply `INTERVAL` from the local start date, then filter the
reachable weekdays with `BYDAY`. With `BYMONTH`, `BYMONTHDAY` or both,
the daily and subdaily indexes keep ranges of
matching slots by local month. Negative month days count back from the
last day of that month. Missing days are skipped and overlapping selectors
such as `31,-1` select the same date only once. Skipping dates preserves
the original interval and weekday phase.
The index grows on demand until the requested boundary, the count limit
or the first repeat of the grid in the Gregorian calendar.

Weekly rules with `COUNT` support `BYMONTH`, signed `BYMONTHDAY` or both.
All weekly queries keep the week sequence defined by `WKST` and `INTERVAL`. With
`BYMONTHDAY`, all days of each active week are eligible unless `BYDAY`
restricts them. Without either day selector, the rule inherits the weekday
of `DTSTART`. For example, `BYMONTH=2;BYMONTHDAY=29,-1` selects the last
day of February once, including in leap years.

The engine filters each nominal date before applying `BYSETPOS`
to the remaining clock slots of that week. For example, if a week spans
January and February, `BYDAY=MO,WE,FR;BYMONTH=1;BYSETPOS=-1` selects
Wednesday when Friday falls in February and Wednesday is still in January.
If both months are selected, Friday is the last match. The engine applies
`DTSTART` and inclusive `UNTIL` after selecting positions. An `UNTIL`
on Thursday excludes that Friday without promoting Wednesday. Each
resolved instant counts once.

Monthly and yearly rules use arithmetic when each period has the same
number of matches. Otherwise the engine indexes counts for at most
`4800 / gcd(4800, INTERVAL)` monthly periods or `400 / gcd(400, INTERVAL)`
yearly periods. Annual `BYSETPOS` ranks the complete local calendar year
before time zone resolution and clipping at `DTSTART`. Signed `BYYEARDAY`
values use the actual year length. `BYWEEKNO` can include dates from
neighboring week years.
Subdaily and annual rules that could require an out-of-range
calendar cursor retain the general traversal, as do UTC daily and weekly
position queries that could reach an incomplete final period.

For local times that may coincide after a forward clock change, the engine
checks zone transitions as needed and counts each resolved instant once.
This includes collisions between years when a skipped December 31
resolves to the same instant as a selected January 1.
The first lookup can therefore depend on the number of intervening
transitions. The index remembers up to four recent periods of constant
UTC offset. Once shifted or repeated local times have passed, it can use
that offset to find a position or resolve an occurrence directly. Earlier
duplicates still count only once, even when a query moves backwards.
The budget still applies to every result returned. RSCALE,
SKIP, Easter offsets and unreachable selectors use the general search.
Week numbers and year days are indexed only for yearly rules.

Directional set queries search relative to their boundary instead of using the
finite `all()` preview. Streaming filters and directional set searches also
throw `RecurrenceSearchLimitError` if their search budget is exhausted.
