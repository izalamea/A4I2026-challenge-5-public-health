# Data dictionary: mobile clinic siting

Reference for the agent. It describes every table that `notebooks/c5_01_load_explore.ipynb`
loads into BigQuery, what each column means, and what the data can and cannot support.

**The job:** help a county health department nurse decide **which neighborhood to send the
mobile clinic van to**, and explain why. Not who to treat, not what to prescribe.

## Where the data lives

- BigQuery dataset: `<PROJECT>.a4i_health` (location `US`).
- One county per load, set by `COUNTY_FIPS` in the notebook (default `13121`, Fulton County, GA).
- Most tables are keyed on `geo_id`: an 11-character census tract ID (state 2 + county 3 +
  tract 6), always zero-padded. A tract is a neighborhood of roughly 1,000–8,000 people.

| Table | One row per | Use it for |
|---|---|---|
| `burden_tracts` | census tract | Who is sick and who will struggle to reach care. **Main table** |
| `tract_access` | census tract | Distance to any care vs. to care that will see the uninsured. **Payoff table** |
| `care_sites` | facility in the county | Where care already exists |
| `care_sites_state` | facility in the state | Same, before the county filter (for cross-border distances) |
| `shortage_areas` | federal shortage designation | Where the government says providers are lacking (a need signal) |
| `shortage_facilities` | designated facility | Clinics serving underserved people (a supply marker, **not** need) |
| `exposure_tracts` | census tract | Air quality (2021), weak at the neighborhood scale |
| `disease_weekly` | week | Current respiratory illness, at the multi-county regional scale |

---

## `burden_tracts` (key: `geo_id`)

Sources: CDC PLACES 2025 release (modeled adult prevalence estimates) joined to CDC/ATSDR Social
Vulnerability Index 2022 (SVI). All `pct_*` values are percentages from 0 to 100.

### Identity and location
| Column | Meaning |
|---|---|
| `geo_id` | Census tract ID, 11 characters |
| `total_pop` | Tract population (PLACES) |
| `latitude`, `longitude` | Tract center point (from PLACES, 2020 tract vintage). Not a parking spot |

### Health burden (PLACES, percent of adults)
| Column | Meaning | Direction |
|---|---|---|
| `pct_uninsured` | Adults **18–64** with no health insurance | high = worse |
| `pct_asthma` | Current asthma | high = worse |
| `pct_copd` | COPD | high = worse |
| `pct_diabetes` | Diagnosed diabetes (screenable on a van with a finger-prick) | high = worse |
| `pct_high_bp` | High blood pressure (screenable with a cuff) | high = worse |
| `pct_checkup` | Had a routine checkup in the past year | **low = worse** |
| `pct_mobility_difficulty` | Serious difficulty walking or climbing stairs | high = worse |
| `pct_selfcare_difficulty` | Difficulty dressing or bathing | high = worse |
| `pct_indep_living_difficulty` | Difficulty doing errands alone | high = worse |
| `pct_any_disability` | Any disability | high = worse |
| `pct_lack_transport` | Lacked reliable transportation in the past year. **Only published for 40 states**; all NULL in CO, FL, KY, OR, PA, SD, TN, TX, VT, WA, WY | high = worse |

### Structural vulnerability (SVI)
| Column | Meaning |
|---|---|
| `svi_total_pop` | Population per SVI |
| `pct_no_vehicle` | Households with no vehicle. Among the strongest siting signals |
| `pctile_no_vehicle` | National percentile rank of `pct_no_vehicle`, 0–1 (1 = worst in the US) |
| `pct_uninsured_all_ages` | Uninsured, **all ages** (different population from `pct_uninsured`) |
| `pctile_uninsured` | National percentile rank of uninsured, 0–1 |
| `pct_disability_svi` | Disability, as SVI measures it |
| `pct_age_65_plus` | Residents 65 and over |
| `pct_age_17_under` | Residents 17 and under |
| `pct_limited_english` | People who speak English "less than well". Drives outreach language |
| `pct_no_internet` | Households with no internet. Online outreach will miss them |
| `pct_mobile_homes` | Housing units that are mobile homes |
| `pct_group_quarters` | People living in group quarters (dorms, nursing homes, jails) |
| `svi_socioeconomic` | SVI Theme 1 percentile, 0–1: poverty, unemployment, housing cost, education, insurance |
| `svi_household` | SVI Theme 2 percentile, 0–1: age, disability, single parents, English proficiency |
| `svi_housing_transport` | SVI Theme 4 percentile, 0–1: housing type, crowding, no vehicle, group quarters |
| `uninsured_gap` | `pct_uninsured` minus `pct_uninsured_all_ages`. Large positive gap roughly means an older tract (Medicare covers most people 65+) |

SVI uses `-999` for missing; the notebook already converted those to NULL.

**Deliberately absent:** SVI Theme 3 (racial and ethnic minority status) and `RPL_THEMES` (the
overall SVI score, which includes Theme 3). Race and ethnicity must **not** be used to rank
neighborhoods. They belong only in a post-hoc equity audit of the recommendations.

---

## `tract_access` (key: `geo_id`)

Computed by the notebook in BigQuery.

| Column | Meaning |
|---|---|
| `geo_id`, `total_pop` | As in `burden_tracts` |
| `pct_uninsured`, `pct_asthma`, `pct_diabetes`, `pct_no_vehicle`, `pct_age_65_plus` | Copied from `burden_tracts` for convenience |
| `km_to_any_care` | Straight-line km from tract center to the nearest care site of any kind in the county |
| `km_to_safety_net` | Straight-line km to the nearest **safety-net** site (`site_kind` = `FQHC` or `Health Center site`): sliding-scale care that will see the uninsured |
| `extra_km_if_uninsured` | `km_to_safety_net - km_to_any_care`. How much farther usable care is if you have no insurance |

Caveats the agent must state when using these:
- **Straight line, not travel time.** Rivers, highways and bus routes are ignored.
- **Federal sites only.** Free clinics, county clinics and pharmacy clinics are missing, so every
  distance is an upper bound. Say "nearest federally recognized site", never "nearest care".
- **Stops at the county line.** A border tract may be closer to a clinic in the next county
  (use `care_sites_state` to check).

---

## `care_sites` and `care_sites_state`

Sources: HRSA / CMS facility layers. `care_sites` is filtered to the county by a spatial join;
`care_sites_state` is the whole state. The same physical clinic can appear twice (once as `FQHC`,
once as `Health Center site`); it is not deduplicated.

| Column | Meaning |
|---|---|
| `site_kind` | `Hospital`, `Critical Access Hospital`, `FQHC`, `Rural Health Clinic`, or `Health Center site` |
| `FACILITY_NM` | Facility name |
| `CMS_PROVIDER_ADDRESS`, `CMS_PROVIDER_CITY`, `CMS_PROVIDER_STATE_ABBR`, `CMS_PROVIDER_ZIP_CD` | Address |
| `latitude`, `longitude` | Location |
| `CMS_PROVIDER_NUM` | Medicare provider number (CMS layers only) |
| `CMS_PROVIDER_CAT_DESC`, `CMS_PROVIDER_CAT_SUB_TYP_DESC` | Medicare provider category and subtype |
| `TOT_OPER_HR_PER_WEEK` | Hours open per week (health-center sites only). A site open 8 h/week is not real coverage |
| `HCC_TYP_DESC`, `HCC_STATUS_DESC`, `HCC_LOC_SETTING_DESC` | Health-center type, status, and setting |
| `SITE_POP_TYP_DESC` | Population the site serves |
| `RURAL_IND` | Rural flag |
| `MHC_SUB_PROG_IND` | Migrant health program flag |
| `SBHC_SUB_PROG_IND` | School-based health center flag |
| `PHPC_SUB_PROG_IND` | Public housing primary care flag |
| `HCH_SUB_PROG_IND` | Health Care for the Homeless flag |
| `county_geo_id`, `county_name` | County the point falls in (`care_sites` only) |

No personal contact columns are loaded, on purpose. Never add them.

---

## `shortage_areas` (Health Professional Shortage Areas, primary care)

Where the federal government says there are not enough primary-care providers. **A need signal.**
Only rows with `HPSA_STATUS_DESC = 'Designated'` are kept; designations proposed for withdrawal
are excluded. No geometry is loaded.

| Column | Meaning |
|---|---|
| `HPSA_SCORE` | 0–25, higher = worse shortage. Includes up to 5 points for travel time: the only travel-burden measure available |
| `HPSA_NM` | Designation name |
| `HPSA_TYP_DESC` | Type: geographic area, population group, etc. |
| `HPSA_STATUS_DESC` | Always `Designated` here |
| `HPSA_DESIGNATION_POP` | Population covered by the designation |
| `HPSA_ESTIMATED_UNDERSERVED_POP`, `HPSA_ESTIMATED_SERVED_POP` | Estimated underserved / served population |
| `HPSA_POVERTY` | Poverty rate in the area |
| `HPSA_FORMAL_RATIO` | Population-to-provider ratio |
| `GEO_ID` | **Mixed grain:** 11 characters = tract, 5 = whole county. Check `geo_id_len` before joining to tracts |
| `geo_id_len` | Length of `GEO_ID` |
| `STATE_COUNTY_FIPS_CD`, `COUNTY_NM` | County |
| `RURAL_STATUS_DESC` | Rural / non-rural |
| `HPSA_DESIGNATION_DT` | Designation date |

**Often empty.** Fulton GA, Santa Clara CA, Harris TX and Travis TX have zero designated areas.
An empty table means "no federal designation", not "no shortage". Say so.

---

## `shortage_facilities`

Facilities designated as serving an underserved population (every FQHC qualifies automatically;
prisons can too). **This marks where care already IS. It is not a need signal.** Never `UNION` it
with `shortage_areas`. Not filtered by status.

| Column | Meaning |
|---|---|
| `HPSA_NM` | Facility name |
| `HPSA_TYP_DESC` | Facility type (e.g. FQHC, Correctional Facility) |
| `HPSA_POPULATION_TYP_DESC` | Population type served |
| `HPSA_SCORE` | 0–25 shortage score |
| `HPSA_STATUS_DESC` | `Designated` or `Proposed For Withdrawal` |
| `ADDRESS`, `CITY`, `ZIP_CD` | Address |
| `HPSA_DESIGNATION_POP` | Population covered |
| `RURAL_STATUS_DESC` | Rural / non-rural |
| `CMN_STATE_COUNTY_FIPS_CD` | County (note the `CMN_` prefix, unlike `shortage_areas`) |
| `latitude`, `longitude` | Location |

---

## `exposure_tracts` (key: `geo_id`)

Source: CDC/EPA daily tract-level PM2.5 model. Covers **2021 only**, despite the dataset title.

| Column | Meaning |
|---|---|
| `mean_pm` | Average daily PM2.5 for 2021, µg/m³ |
| `max_pm` | Worst single day, µg/m³ |
| `days_over_12`, `days_over_20`, `days_over_25`, `days_over_35` | Days in 2021 above each threshold |

**Do not rank neighborhoods by `mean_pm`.** It comes from a 12 km grid, so tracts within a county
are nearly identical (about 5% spread). It is valid for comparing counties and for spotting bad
days. `days_over_*` varies a little more, but near the threshold it is partly model noise.

---

## `disease_weekly` (one row per week)

Source: CDC National Syndromic Surveillance Program (emergency department visits). About 9 days
behind real time.

| Column | Meaning |
|---|---|
| `week_end` | Week ending date |
| `percent_visits_covid`, `percent_visits_influenza`, `percent_visits_rsv` | % of ED visits for each illness |
| `percent_visits_combined` | % of ED visits for the three combined |
| `percent_visits_smoothed_covid`, `_influenza`, `_rsv`, `_combined` | Smoothed versions of the above |
| `ed_trends_covid`, `ed_trends_influenza`, `ed_trends_rsv` | Trend label (e.g. increasing, decreasing, no change, data unavailable) |
| `hsa` | The Health Service Area the numbers actually describe |
| `hsa_counties` | Counties in that area |
| `fips`, `county`, `geography`, `trend_source` | County key, county name, state, source label |

**These are regional, not county or neighborhood numbers.** The same value is written onto every
county in the Health Service Area. Never say "rising in this neighborhood". Some large counties
(the Bronx, Santa Clara) have no values at all: NULL means "we cannot tell", not "no increase".

---

## How to use this for a siting recommendation

1. **Rank tracts on need × distance × population.** Core signals: `pct_uninsured`,
   `pct_no_vehicle` (or `pctile_no_vehicle`), `km_to_safety_net` and `extra_km_if_uninsured`,
   weighted by `total_pop`. Many people, no insurance, no car, far from affordable care.
2. **Add who cannot travel:** `pct_age_65_plus`, `pct_mobility_difficulty`, `pct_any_disability`,
   `pct_lack_transport` (where published).
3. **Decide the van's services** from `pct_diabetes`, `pct_high_bp` and low `pct_checkup`
   (screening), or `pct_asthma` / `pct_copd` (respiratory).
4. **Plan outreach** with `pct_limited_english` (language) and `pct_no_internet` (flyers over web).
5. **Check existing supply:** nearby `care_sites` and their `TOT_OPER_HR_PER_WEEK`.
6. **Use `HPSA_SCORE`** from `shortage_areas` when the county has any.
7. **Audit the result** afterwards against demographics the ranking was not allowed to use, and
   report what you find.

## Rules for every answer

- **Name the scale of each claim:** tract (PLACES, SVI, distances), facility point, 12 km grid
  (air), or multi-county region (disease trend). Do not blend them into one sentence.
- **PLACES values are modeled estimates**, not counts. Tracts a point or two apart may not really
  differ.
- **Distances are straight-line, federal-only, within the county.** Say so.
- **Missing is not zero.** Empty `shortage_areas`, NULL `pct_lack_transport`, NULL disease trends
  all mean "no data", and the answer must say that.
- **The output is a neighborhood (tract), not a parking spot.** The exact location (a church,
  school or grocery lot) needs local knowledge from the nurse.
- **No patient-level advice.** The agent plans where the van goes; it does not diagnose, triage
  or treat anyone.
