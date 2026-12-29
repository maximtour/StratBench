// picks the real days each simulated path is made of
use rand::Rng;
use std::collections::HashMap;
use std::ops::Range;

use crate::models::{CarlosSamplingTechnique, Sampling, SamplingSettings, Series};

// every sampling function has this shape, returns days[path][step]
// days start at 1, each one needs a previous bar
type Sampler = fn(
    series: &[&Series], // tickers that share the days
    num_sims: usize,    // number of paths
    horizon: usize,     // days per path
    settings: &SamplingSettings,
) -> Vec<Vec<usize>>;

// grab the function of a technique
fn sampler(technique: CarlosSamplingTechnique) -> Sampler {
    match technique {
        CarlosSamplingTechnique::RandomHistoric => sample_random_historic,
        CarlosSamplingTechnique::PolitisWhite => sample_politis_white,
    }
}

// pick the days of every path, all tickers share them
pub fn sample_days(
    series: &HashMap<String, Series>,
    sampling: &Sampling,
    num_sims: usize,
    horizon: usize, // days per path
) -> Vec<Vec<usize>> {
    let all: Vec<&Series> = series.values().collect();
    let sample = sampler(sampling.kind);
    let settings = &sampling.settings;

    // the first ticker has the dates, same as the data tab
    let first = series.iter().min_by_key(|(name, _)| *name);
    let Some((_, dates)) = first.filter(|_| settings.group_bars > 0) else {
        return sample(&all, num_sims, horizon, settings);
    };

    // sample groups like they're bars, then unfold them
    let groups = group_bars(dates, shortest_series(&all), settings.group_bars);
    let grouped: Vec<Series> = all.iter().map(|s| s.last_rows(&groups)).collect();
    let paths = sample(&grouped.iter().collect::<Vec<_>>(), num_sims, horizon, settings);

    paths
        .iter()
        .map(|path| path.iter().flat_map(|&g| groups[g].clone()).take(horizon).collect())
        .collect()
}

// split every date into groups of `size` bars, the last one gets the rest
fn group_bars(series: &Series, len: usize, size: usize) -> Vec<Range<usize>> {
    let date = |i| series.time(i).and_then(|time| time.split(['T', ' ']).next());

    let mut groups: Vec<Range<usize>> = Vec::new();
    for i in 0..len {
        match groups.last_mut() {
            Some(group) if group.len() < size && date(group.start) == date(i) => group.end = i + 1,
            _ => groups.push(i..i + 1),
        }
    }

    // the first group is never picked, so we need a second one
    if groups.len() == 1 {
        groups.push(1..len);
    }
    groups
}

// ctrl+g can skip the ui check for this
pub fn check_sampling(sampling: &Sampling) -> Result<(), String> {
    let settings = &sampling.settings;

    if settings.window_min > settings.window_max {
        return Err("min window size can't be bigger than the max".to_string());
    }

    Ok(())
}

// random days, one at a time or in windows
fn sample_random_historic(
    series: &[&Series],
    num_sims: usize,
    horizon: usize,
    settings: &SamplingSettings,
) -> Vec<Vec<usize>> {
    let len = shortest_series(series);
    let mut rng = rand::rng();

    let mut paths = Vec::with_capacity(num_sims);
    for _ in 0..num_sims {
        let mut days = Vec::with_capacity(horizon);

        while days.len() < horizon {
            // window or single day
            let size = if rng.random_bool(settings.window_percent / 100.0) {
                rng.random_range(settings.window_min..=settings.window_max)
            } else {
                1
            };

            // stop early if the path is full
            let mut day = rng.random_range(1..len);
            for _ in 0..size.min(horizon - days.len()) {
                days.push(day);
                day = next_day(day, len);
            }
        }
        paths.push(days);
    }

    paths
}

// runs of consecutive days, average length comes from the data
fn sample_politis_white(
    series: &[&Series],
    num_sims: usize,
    horizon: usize,
    _settings: &SamplingSettings, // not needed
) -> Vec<Vec<usize>> {
    let len = shortest_series(series);
    let mut rng = rand::rng();

    // use the longest block for each ticker
    let mut block_length: f64 = 1.0;
    for s in series {
        block_length = block_length.max(politis_white_block_length(&changes(s)));
    }

    // chance to end the run at each step
    let new_run_chance = 1.0 / block_length;

    // init the paths
    let mut paths = Vec::with_capacity(num_sims);

    // for each sim
    for _ in 0..num_sims {
        let mut days = Vec::with_capacity(horizon);
        let mut day = rng.random_range(1..len);

        for _ in 0..horizon {
            days.push(day);

            // start a new run or keep going
            day = if rng.random_bool(new_run_chance) {
                rng.random_range(1..len)
            } else {
                next_day(day, len)
            };
        }
        paths.push(days);
    }

    paths
}

// best average block length for the data
// politis & white (2004), corrected in 2009
fn politis_white_block_length(values: &[f64]) -> f64 {
    let n = values.len() as f64;
    let mean = values.iter().sum::<f64>() / n;
    let centred: Vec<f64> = values.iter().map(|v| v - mean).collect();

    // flat series, nothing to keep
    let variance = autocovariance(&centred, 0);
    if variance == 0.0 {
        return 1.0;
    }

    // how many quiet lags we need, and where to stop looking
    let quiet_lags = (n.log10().ceil() as usize).max(5);
    let max_lag = n.sqrt().ceil() as usize + quiet_lags;

    let covariances: Vec<f64> = (0..=max_lag + quiet_lags)
        .map(|lag| autocovariance(&centred, lag))
        .collect();

    // find where the correlation turns into noise
    let threshold = 2.0 * (n.log10() / n).sqrt();
    let mut last_lag = max_lag;
    for lag in 0..max_lag {
        let next = &covariances[lag + 1..=lag + quiet_lags];
        if next.iter().all(|c| (c / variance).abs() < threshold) {
            last_lag = lag;
            break;
        }
    }
    let bandwidth = (2 * last_lag.max(1)).min(max_lag);

    // sum the covariances, fade out the second half
    let mut long_run_variance = variance;
    let mut weighted_sum = 0.0;
    for lag in 1..=bandwidth {
        let weight = (2.0 * (1.0 - lag as f64 / bandwidth as f64)).min(1.0);

        // times 2, lags go both ways
        long_run_variance += 2.0 * weight * covariances[lag];
        weighted_sum += 2.0 * weight * lag as f64 * covariances[lag];
    }

    // block length, capped so we have enough blocks
    let length = (n * weighted_sum.powi(2) / long_run_variance.powi(2)).cbrt();
    let max_length = (3.0 * n.sqrt()).min(n / 3.0).ceil();
    length.min(max_length).max(1.0)
}

// how much a series moves with itself `lag` steps ago
// the mean is already removed
fn autocovariance(centred: &[f64], lag: usize) -> f64 {
    let sum: f64 = centred
        .iter()
        .zip(centred.iter().skip(lag))
        .map(|(a, b)| a * b)
        .sum();
    sum / centred.len() as f64
}

// returns for ohlc, differences for values
fn changes(series: &Series) -> Vec<f64> {
    let mut changes = Vec::with_capacity(series.len());
    for i in 1..series.len() {
        let (previous, current) = (series.level(i - 1), series.level(i));
        changes.push(match series {
            Series::Ohlc(_) => current / previous - 1.0,
            Series::Value(_) => current - previous,
        });
    }

    changes
}

// next day, wraps around at the end
fn next_day(day: usize, len: usize) -> usize {
    if day + 1 < len { day + 1 } else { 1 }
}

// all series have the same length
fn shortest_series(series: &[&Series]) -> usize {
    series.iter().map(|s| s.len()).min().unwrap_or(0)
}

#[cfg(test)]
#[path = "tests/sampling.rs"]
mod tests;
