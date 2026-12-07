import pytest
from fixture_site import build_site, serve

from mpa_crawler.crawler import CrawlConfig, Crawler
from mpa_crawler.netguard import BlockedAddressError, check_host, is_public


@pytest.mark.parametrize(
    "address",
    [
        "127.0.0.1",
        "10.1.2.3",
        "172.16.0.1",
        "192.168.1.1",
        "169.254.169.254",  # cloud metadata
        "100.64.0.1",  # carrier-grade NAT
        "0.0.0.0",
        "::1",
        "fd00::1",
        "fe80::1%eth0",
        "::ffff:127.0.0.1",
        "224.0.0.1",
        "not-an-ip",
    ],
)
def test_private_and_special_addresses_are_not_public(address: str) -> None:
    assert not is_public(address)


@pytest.mark.parametrize("address", ["93.184.215.14", "2606:4700::6810:84e5"])
def test_global_addresses_are_public(address: str) -> None:
    assert is_public(address)


def test_check_host_refuses_loopback() -> None:
    with pytest.raises(BlockedAddressError):
        check_host("localhost", 80)
    with pytest.raises(BlockedAddressError):
        check_host("127.0.0.1", 80)


def test_crawler_refuses_a_private_site_unless_allowed() -> None:
    with serve(build_site()) as site:
        base = site.base
        blocked = Crawler(CrawlConfig(base_url=base, rps=1000), allow_private=False)
        blocked.seed()
        stats = blocked.run()
        assert stats.pdfs_found == 0
        assert stats.errors >= 1

        allowed = Crawler(CrawlConfig(base_url=base, rps=1000), allow_private=True)
        allowed.seed()
        assert allowed.run().pdfs_found > 0
