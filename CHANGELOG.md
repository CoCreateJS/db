## [2.1.2](https://github.com/CoCreateJS/db/compare/v2.1.1...v2.1.2) (2026-12-13)


### Bug Fixes

* **db:** resolve organization host mappings ([56a9228](https://github.com/CoCreateJS/db/commit/56a922894c3682a4edd049717efd2c523ab0277e))
* resolve awareness lifecycle regressions ([b85e995](https://github.com/CoCreateJS/db/commit/b85e99582e4958d661d9f4e758c4157355e19353))


### Performance Improvements

* **query:** reduce bounded sort compaction overhead ([bba79e1](https://github.com/CoCreateJS/db/commit/bba79e19acf6e8c9be98c20ab2a9c98f2397001e))

## [2.1.1](https://github.com/CoCreateJS/db/compare/v2.1.0...v2.1.1) (2026-12-10)


### Bug Fixes

* update CoCreate dependency ranges ([0c95d50](https://github.com/CoCreateJS/db/commit/0c95d507076b9a2c76ce44539e9dfde44a62c099))

# [2.1.0](https://github.com/CoCreateJS/db/compare/v2.0.0...v2.1.0) (2026-12-10)


### Bug Fixes

* **db:** avoid duplicate execution of routed socket events ([42ba02e](https://github.com/CoCreateJS/db/commit/42ba02e58cacdb95b7b01d743033227304b9e0c9))
* **db:** forward routed CRUD requests ([50d88f6](https://github.com/CoCreateJS/db/commit/50d88f6add90c3a10ef9c87390e73ae6b994dfd0))
* update dependencies and release automation ([65c651a](https://github.com/CoCreateJS/db/commit/65c651a0334660aeefffbf11bb0223cbca2e50e2))


### Features

* add native awareness with clusterId metadata ([fe51b17](https://github.com/CoCreateJS/db/commit/fe51b173bfad93a669f023e33343f771d4a5b583))
* **client:** support local-only execute ([e3ca991](https://github.com/CoCreateJS/db/commit/e3ca991ddf5eb1ac51ca0879b5bfb3bda333fc2e))
* **query:** use indexes for geospatial filters ([228bbd0](https://github.com/CoCreateJS/db/commit/228bbd0a5f2607045264c8465608c821b69ce7c1))


### Performance Improvements

* optimize tree query execution ([65cc3ba](https://github.com/CoCreateJS/db/commit/65cc3bad5756f44958890dcbba749b8e686a0472))

# [2.0.0](https://github.com/CoCreateJS/db/compare/v1.1.0...v2.0.0) (2026-12-04)


* feat!: use camelCase identity fields ([3147d47](https://github.com/CoCreateJS/db/commit/3147d47cd0c26ec066eafe8fb79f3df31450f4a1))


### Bug Fixes

* align CRUD methods with DB namespace ([9ea0740](https://github.com/CoCreateJS/db/commit/9ea07408e00a621f2f0afff4991fba6d81354aa9))
* **db:** use organizationId as platform identity ([9672600](https://github.com/CoCreateJS/db/commit/9672600273f623f2dd1583f49b60e305dc75a402))
* point browser entry to client bundle ([0354348](https://github.com/CoCreateJS/db/commit/0354348f6194a3d5f0c63c81d68f69998d4b43c3))


### Features

* **db:** add browser client and improve persistence ([d6f194c](https://github.com/CoCreateJS/db/commit/d6f194cab1f22b9139f933e4ea4087a59890bd21))
* **db:** refine persistence queues and harvesting ([7d46d0b](https://github.com/CoCreateJS/db/commit/7d46d0b5eedec45a4f6bc95b62ee26d0471768a9))
* **db:** resolve organization roots and persistence ([4f88ef5](https://github.com/CoCreateJS/db/commit/4f88ef5f03023404d7593f127597241d7aa93d6d))
* **db:** return CRUD awareness references ([4ac9c79](https://github.com/CoCreateJS/db/commit/4ac9c798481b3b480dd39c45222fa24d764558d8))
* **db:** route browser execution through socket ([059ecb5](https://github.com/CoCreateJS/db/commit/059ecb5182ede0776e7e6c050d2ea46f73fbed9c))
* execute database trees on worker processes ([9246710](https://github.com/CoCreateJS/db/commit/924671008ad75be202dd7307f1e2a216e1dad81b))
* separate index and disk queue accounting ([20897c1](https://github.com/CoCreateJS/db/commit/20897c1a826b33216d4acfd28a68c8689423b073))


### Performance Improvements

* checkpoint database tree optimization ([5ff628a](https://github.com/CoCreateJS/db/commit/5ff628a817fa89a00d042a752e9d683d21b6409d))
* **db:** batch tree indexing and scope organizations ([8ebc6d1](https://github.com/CoCreateJS/db/commit/8ebc6d156fb6c19878e0e04a1af1b2a91c8ce663))
* **db:** build leaf log indexes from snapshot metadata ([40cb7fd](https://github.com/CoCreateJS/db/commit/40cb7fd5c0308b97adc5ade6eff710172775dc22))
* **db:** checkpoint read and indexing improvements ([44ada80](https://github.com/CoCreateJS/db/commit/44ada807b28ef6b8b9d5be0320df83e898c7021e))
* **db:** group pending index work by branch ([fc17a11](https://github.com/CoCreateJS/db/commit/fc17a1171a7d51489aec493f9501031ff75e547e))
* **db:** refill Bucket dispatch slots without rescanning on completion ([afee949](https://github.com/CoCreateJS/db/commit/afee949beecaf71f1f6b3b03debedd973d2cfb3c))
* **db:** reuse derived Bucket signing keys ([06e2655](https://github.com/CoCreateJS/db/commit/06e265566e23763c8b0166da43e6fa361c4614da))
* **db:** reuse normalized OPFS storage paths ([4429d32](https://github.com/CoCreateJS/db/commit/4429d327a3e7854326c19846a9d52bdb363586fb))
* **db:** reuse scoped persistence queue paths ([0610a5d](https://github.com/CoCreateJS/db/commit/0610a5de2bed7d1c8d5b91a14915dfcbccece344))
* **db:** skip redundant waits in the Node disk adapter ([7156da9](https://github.com/CoCreateJS/db/commit/7156da9edd1cf9a9cdac1902834028f91deefd66))
* reduce database mutation and index work ([b11817c](https://github.com/CoCreateJS/db/commit/b11817c6f6cc95218cc577e934eca2a38e4d82a7))


### BREAKING CHANGES

* Replace organization_id and user_id contracts with organizationId and userId.

# [1.1.0](https://github.com/CoCreateJS/db/compare/v1.0.0...v1.1.0) (2026-11-22)


### Bug Fixes

* Add scope resolution benchmarks and reporting ([a12e3cb](https://github.com/CoCreateJS/db/commit/a12e3cbe957c30e8e0159719ce44be220fe669fd))
* consume existing dot notation utility API ([81932dc](https://github.com/CoCreateJS/db/commit/81932dc67061c6d3ddafe4f2ce3de6488d184495))
* **db:** align indexed queries with strict utils semantics ([4dccde1](https://github.com/CoCreateJS/db/commit/4dccde14ba2f645043954617648d7a75be326dfa))
* optimize index value handling in createRecord and flattenIndexValues ([eb6f63f](https://github.com/CoCreateJS/db/commit/eb6f63fdbfd29a85bf64f2156ad3c52f77269d35))
* restore scope-aware DB entry points ([f6dc6d8](https://github.com/CoCreateJS/db/commit/f6dc6d8f00ac0d7fc30b57360989d48c8fd4456f))


### Features

* add configurable artifact scopes ([0036d5e](https://github.com/CoCreateJS/db/commit/0036d5e57098987ced094709eb78c1435237e2ad))
* adopt flat UUID artifact database model ([1b5d178](https://github.com/CoCreateJS/db/commit/1b5d178d8a6198d3f8c891a660a72b39e7cf878f))
* **crud:** implement update function for artifact management ([2955244](https://github.com/CoCreateJS/db/commit/2955244dea8f32f0a7ebc16108239a82e721f58a))
* **db:** checkpoint live artifacts and local residency ([0191af0](https://github.com/CoCreateJS/db/commit/0191af01a9abd26ff2ae553fa4d04a7cf953daa8))
* **db:** checkpoint pressure-driven disk residency ([7d9c347](https://github.com/CoCreateJS/db/commit/7d9c347d0385de84d9aefa6acbb00dafec9edaa7))


### Performance Improvements

* streamline DB index traversal and grouping ([a2e59a9](https://github.com/CoCreateJS/db/commit/a2e59a9d5b3257f9d21a5101d0461042675ecb5a))

# 1.0.0 (2026-11-14)


### Bug Fixes

* cache DB files on demand and validate query and update operators ([5ccb279](https://github.com/CoCreateJS/db/commit/5ccb279294b234cab14ee83317e0fb7fd155b7c1))
* checkpoint CoCreateDB storage and module updates ([466ccb7](https://github.com/CoCreateJS/db/commit/466ccb79472d5516ab63fb9f85b52f6e358f1257))
* preserve live DB state and deliver resolved update documents ([ca71ca0](https://github.com/CoCreateJS/db/commit/ca71ca01e76b2f65f08272351cdd70710b387a0f))
* reduce write-path copies and holder lookups ([8e78687](https://github.com/CoCreateJS/db/commit/8e78687eaff65f121932480dfc5859ed7f229a9a))


### Features

* add distributed availability index ([94be4a9](https://github.com/CoCreateJS/db/commit/94be4a9d37b298991b614503efc0a44aaccd4d99))
* expand filesystem CRUD and distributed indexes ([1679dce](https://github.com/CoCreateJS/db/commit/1679dce46420c840652aa8ad5189cdb5e787475b))
* highlight distributed data support ([60c1d25](https://github.com/CoCreateJS/db/commit/60c1d259c44eb7d747f10ee0528fc9c428d1182c))
* launch CoCreateDB document database ([5032be3](https://github.com/CoCreateJS/db/commit/5032be39ebef6f54e4f66ebed3a4bfcfd7d65e1a))
* unify update patches and split local and peer distribution ([cb6aac3](https://github.com/CoCreateJS/db/commit/cb6aac336e7d8fe8ece49c26333fc07a02b00ee8))

# Changelog

This project is a new module based on the CoCreate Authenticate starter.

Releases will be recorded here when they begin.
