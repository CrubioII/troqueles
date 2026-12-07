from rest_framework.pagination import PageNumberPagination


class FlexiblePagination(PageNumberPagination):
    """Same 50-per-page default; the infinite-scroll lists ask for smaller
    pages with ?page_size=N so the first paint is fast."""

    page_size = 50
    page_size_query_param = "page_size"
    max_page_size = 100
